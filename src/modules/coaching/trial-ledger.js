/**
 * Trial money for coaches: the commission split of a paid trial and the coach's trial ledger
 * (a statement of every lead, paid and free).
 *
 * Split (fixed on the trial at booking, so later % changes never touch it):
 *   commissionPercent  the coach's own % (coachFinances/{coachId}.trialCommissionPercent), else
 *                      the trial settings' default (trialCommissionPercent)
 *   commission         round(price × % / 100)  kept by TurfBuddie
 *   coachShare         price − commission      owed to the coach (paid by hand, like plans)
 *
 * Refunds reverse both in proportion to the amount refunded, so a full refund leaves the coach
 * and TurfBuddie ₹0. The payments ledger (ledgerEntries) does the same in paise through
 * `breakdown.refundSplit: "proportional"`.
 *
 * The statement is built from the trial documents, not from ledgerEntries, because free trials
 * move no money but are still leads the coach should see.
 */
import { toPaise } from '#src/modules/payments/money.js';

import { plansRepository } from './plans.repository.js';
import { CANCELLED_BY, REFUND_STATUS, TRIAL_STATUS } from './trial.model.js';

/** The commission % for a coach's next paid trial, and where it comes from. */
export async function trialCommissionFor(coachId, settings, { tx } = {}) {
  const own = (await plansRepository.findFinance(coachId, { tx }))?.trialCommissionPercent;
  return typeof own === 'number'
    ? { percent: own, source: 'coach' }
    : { percent: settings.trialCommissionPercent ?? 0, source: 'default' };
}

/** The split of a trial price (₹, whole rupees). Free: no commission, nothing owed. */
export function splitTrialPrice(price, percent) {
  if (!(price > 0)) return { commissionPercent: null, commission: 0, coachShare: 0 };
  const commission = Math.round((price * percent) / 100);
  return { commissionPercent: percent, commission, coachShare: price - commission };
}

/** Payments-platform breakdown of a paid trial (paise), for the payments ledger. */
export function trialBreakdown(trial) {
  return {
    basePaise: toPaise(trial.price),
    commissionPaise: toPaise(trial.commission),
    payeeSharePaise: toPaise(trial.coachShare),
    payee: { type: 'coach', id: trial.coachId },
    refundSplit: 'proportional',
  };
}

/** Customer left without paying: never a lead. */
const unpaidCancel = (t) => t.price > 0 && !t.paymentId && t.cancelledBy === CANCELLED_BY.CUSTOMER;

/** Is this trial a lead (a real booking the coach got)? Unpaid holds are not. */
export function isLead(t) {
  if ([TRIAL_STATUS.AWAITING_PAYMENT, TRIAL_STATUS.EXPIRED].includes(t.status)) return false;
  return !unpaidCancel(t);
}

const iso = (d) => (d ? d.toISOString() : null);

/**
 * One statement line. Older trials booked before the split was saved: TurfBuddie kept the whole
 * price (commission = price, coachShare 0), as their payments recorded.
 */
export function ledgerLine(t) {
  const price = t.price ?? 0;
  const paid = price > 0;
  const commission = paid ? (t.commission ?? price) : 0;
  const coachShare = paid ? (t.coachShare ?? 0) : 0;
  const refunded =
    paid && t.refundStatus === REFUND_STATUS.REFUNDED
      ? Math.min(t.refundAmount ?? price, price)
      : 0;
  // Same rounding as the payments ledger (paise), shown in rupees.
  const back = (part) =>
    paid ? Math.round((toPaise(part) * toPaise(refunded)) / toPaise(price)) / 100 : 0;
  const coachShareReversed = back(coachShare);
  const commissionReversed = back(commission);
  return {
    trialId: t.id,
    bookedAt: iso(t.createdAt),
    start: iso(t.start),
    status: t.status,
    studentName: t.studentName,
    customerName: t.customerName,
    type: paid ? 'paid' : 'free',
    price,
    commissionPercent: paid ? (t.commissionPercent ?? null) : null,
    commission,
    coachShare,
    refund: {
      status: t.refundStatus ?? REFUND_STATUS.NONE,
      amount: refunded,
      at: iso(t.refundedAt),
    },
    // Net after refunds (₹, may have paise when a partial refund splits unevenly).
    coachEarning: round2(coachShare - coachShareReversed),
    platformEarning: round2(commission - commissionReversed),
  };
}

const round2 = (n) => Math.round(n * 100) / 100;

const sum = (lines, key) => round2(lines.reduce((acc, l) => acc + l[key], 0));

/**
 * The coach's trial ledger: every lead (paid and free), newest booking first, with totals.
 * @param {object[]} trials the coach's trials
 * @param {{ from?: Date, to?: Date }} range on the booking time (createdAt), `to` exclusive
 */
export function trialStatement(trials, { from, to } = {}) {
  const lines = trials
    .filter(isLead)
    .filter((t) => (!from || t.createdAt >= from) && (!to || t.createdAt < to))
    .sort((a, b) => (b.createdAt?.getTime() ?? 0) - (a.createdAt?.getTime() ?? 0))
    .map(ledgerLine);
  const byStatus = {};
  for (const l of lines) byStatus[l.status] = (byStatus[l.status] ?? 0) + 1;
  const paid = lines.filter((l) => l.type === 'paid');
  return {
    totals: {
      leads: lines.length,
      paidLeads: paid.length,
      freeLeads: lines.length - paid.length,
      byStatus,
      collected: sum(paid, 'price'),
      refunded: round2(paid.reduce((acc, l) => acc + l.refund.amount, 0)),
      coachEarning: sum(lines, 'coachEarning'),
      platformEarning: sum(lines, 'platformEarning'),
    },
    lines,
  };
}
