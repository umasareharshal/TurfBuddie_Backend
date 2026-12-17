/**
 * `ledgerEntries`: append-only money journal, in paise. Every captured payment and every
 * processed refund writes entries; balances (what we owe a turf owner or coach, platform
 * revenue) are sums over entries, never edited numbers.
 *
 * Entry ids are deterministic (`{paymentId}_{kind}_{key}`), so writing the same entries twice
 * (a retried transaction) does not double count.
 *
 *   account                    sign  meaning
 *   customer                    +    money received from the customer (payment)
 *   customer                    -    money returned to the customer (refund)
 *   platform_fee / commission   +    platform revenue
 *   payee:<type>:<id>           +    owed to the turf owner / coach (payout settles it)
 *   platform_fee / commission / payee  -  reversed by a refund, when the payment's breakdown
 *                                         says so (refundSplit: "proportional", e.g. trials)
 */
import { setDoc } from '#src/core/db/transaction.js';
import { COLLECTIONS, collection } from '#src/infrastructure/collections.js';

const entries = () => collection(COLLECTIONS.LEDGER_ENTRIES);

/** Ledger entries for a fulfilled payment, from its breakdown. */
export function paymentEntries(payment, now = new Date()) {
  const b = payment.breakdown ?? {};
  const base = {
    paymentId: payment.id,
    purpose: payment.purpose,
    referenceId: payment.referenceId,
    currency: payment.currency,
    createdAt: now.toISOString(),
  };
  const list = [
    { key: 'customer', account: 'customer', amountPaise: payment.amountPaise },
    { key: 'platform_fee', account: 'platform_fee', amountPaise: b.platformFeePaise ?? 0 },
    { key: 'commission', account: 'commission', amountPaise: b.commissionPaise ?? 0 },
    b.payee && {
      key: 'payee',
      account: `payee:${b.payee.type}:${b.payee.id}`,
      amountPaise: b.payeeSharePaise ?? 0,
    },
  ];
  return list
    .filter((e) => e && e.amountPaise > 0)
    .map(({ key, ...e }) => ({
      id: `${payment.id}_payment_${key}`,
      kind: 'payment',
      ...base,
      ...e,
    }));
}

/** Ledger entry for a processed refund (customer side only; payee recovery is decided later). */
export function refundEntry(payment, refund, now = new Date()) {
  return {
    id: `${payment.id}_refund_${refund.refundId}`,
    kind: 'refund',
    paymentId: payment.id,
    purpose: payment.purpose,
    referenceId: payment.referenceId,
    currency: payment.currency,
    account: 'customer',
    amountPaise: -refund.amountPaise,
    refundId: refund.refundId,
    createdAt: now.toISOString(),
  };
}

/** Part of `partPaise` that `refundedPaise` (of `totalPaise`) takes back, rounded. */
const shareOf = (partPaise, refundedPaise, totalPaise) =>
  totalPaise > 0 ? Math.round((partPaise * Math.min(refundedPaise, totalPaise)) / totalPaise) : 0;

/**
 * Ledger entries for a processed refund. The customer entry always; with
 * `breakdown.refundSplit: "proportional"` (a fulfilled payment, refunded on its own gateway
 * payment) also reversals of the platform fee, commission and payee share, in proportion to
 * the amount refunded. Computed on the running total (`refundedBeforePaise` + this refund),
 * so several partial refunds add up exactly and a full refund nets every account to 0.
 * @param {number} refundedBeforePaise refunded on this payment before this refund
 */
export function refundEntries(payment, refund, refundedBeforePaise = 0, now = new Date()) {
  const customer = refundEntry(payment, refund, now);
  const b = payment.breakdown ?? {};
  const reverses =
    b.refundSplit === 'proportional' &&
    !payment.rejectReason && // a rejected payment wrote no split, nothing to reverse
    refund.gatewayPaymentId === payment.gatewayPaymentId;
  if (!reverses) return [customer];

  const total = payment.amountPaise;
  const after = refundedBeforePaise + refund.amountPaise;
  const parts = [
    { key: 'platform_fee', account: 'platform_fee', paise: b.platformFeePaise ?? 0 },
    { key: 'commission', account: 'commission', paise: b.commissionPaise ?? 0 },
    b.payee && {
      key: 'payee',
      account: `payee:${b.payee.type}:${b.payee.id}`,
      paise: b.payeeSharePaise ?? 0,
    },
  ];
  const reversals = parts
    .filter(Boolean)
    .map(({ key, account, paise }) => ({
      key,
      account,
      amountPaise: -(shareOf(paise, after, total) - shareOf(paise, refundedBeforePaise, total)),
    }))
    .filter((e) => e.amountPaise !== 0)
    .map(({ key, ...e }) => ({ ...customer, ...e, id: `${customer.id}_${key}` }));
  return [customer, ...reversals];
}

export const ledgerRepository = {
  async append(list, { tx } = {}) {
    for (const { id, ...entry } of list) {
      await setDoc(entries().doc(id), entry, tx);
    }
  },
};
