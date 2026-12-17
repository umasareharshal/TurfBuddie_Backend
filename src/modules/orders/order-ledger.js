/**
 * Ledger entries (payments/ledger.repository.js) for an order, derived from the order document
 * alone. Orders keep their own payment / refund engine (order-lifecycle.js); this only records
 * the money movements in the common `ledgerEntries` journal, next to the payments platform's.
 *
 *   share captured             customer   +captured amount           (money received)
 *   order confirmed            payee:turf:<turfId>  +sum of booking payouts (owed to the owner)
 *                              commission +the rest (platform revenue, platform fee included)
 *   confirmed order cancelled  payee / commission reversed (the bookings are cancelled)
 *   share refund processed     customer   -refunded amount
 *
 * Every entry has a deterministic id and a date taken from the order (capturedAt, confirmedAt,
 * refundedAt...), so the same state always gives the same entries: diffEntries() returns only
 * those a change adds, and writing one twice changes nothing.
 */
import { toPaise } from '#src/modules/payments/money.js';
import { PAYMENT_PURPOSE } from '#src/modules/payments/payment.model.js';

import { CLOSED_STATUSES, PAYMENT_MODE, REFUND_STATUS, SHARE_STATUS } from './order.model.js';

const iso = (value, fallback) => {
  const d = value instanceof Date ? value : new Date(value ?? NaN);
  return Number.isNaN(d.getTime()) ? fallback : d.toISOString();
};

/** The ledger split of a confirmed order, mirroring the bookings' price / commission / payout. */
export function orderSettlementPaise(raw) {
  const perSlot = raw.pricing?.perSlot;
  const slots = raw.timeSlots?.length ?? 0;
  const payeePaise = perSlot ? toPaise(perSlot.payout) * slots : 0;
  return { payeePaise, commissionPaise: raw.amountPaise - payeePaise };
}

/**
 * @param {string} orderId
 * @param {object} raw the stored order document (order.raw)
 * @returns {object[]} entries with `id`
 */
export function orderEntries(orderId, raw) {
  const fallback = iso(raw.updatedAt, iso(raw.createdAt, new Date(0).toISOString()));
  const base = {
    kind: 'payment',
    orderId,
    purpose:
      raw.paymentMode === PAYMENT_MODE.FULL
        ? PAYMENT_PURPOSE.TURF_BOOKING
        : PAYMENT_PURPOSE.SPLIT_SHARE,
    referenceId: orderId,
    currency: raw.currency ?? 'INR',
  };
  const list = [];

  for (const s of raw.shares ?? []) {
    if (s.status !== SHARE_STATUS.CAPTURED || !s.razorpayPaymentId) continue;
    const paymentRef = { shareIndex: s.index, gatewayPaymentId: s.razorpayPaymentId };
    list.push({
      ...base,
      ...paymentRef,
      id: `order_${orderId}_s${s.index}_${s.razorpayPaymentId}_in`,
      account: 'customer',
      amountPaise: s.authorizedAmountPaise ?? s.amountPaise,
      createdAt: iso(s.capturedAt ?? s.authorizedAt, fallback),
    });
    if (s.refundStatus === REFUND_STATUS.PROCESSED) {
      list.push({
        ...base,
        ...paymentRef,
        id: `order_${orderId}_s${s.index}_${s.razorpayPaymentId}_refund_${s.refundId ?? 'refund'}`,
        kind: 'refund',
        refundId: s.refundId ?? null,
        account: 'customer',
        amountPaise: -(s.refundAmountPaise ?? s.authorizedAmountPaise ?? s.amountPaise),
        createdAt: iso(s.refundedAt, fallback),
      });
    }
  }

  if (raw.settlement) {
    const { payeePaise, commissionPaise } = orderSettlementPaise(raw);
    const accounts = [
      ['payee', `payee:turf:${raw.turfId}`, payeePaise],
      ['commission', 'commission', commissionPaise],
    ].filter(([, , amount]) => amount !== 0);
    const confirmedAt = iso(raw.confirmedAt, fallback);
    for (const [key, account, amountPaise] of accounts) {
      list.push({
        ...base,
        id: `order_${orderId}_settle_${key}`,
        account,
        amountPaise,
        createdAt: confirmedAt,
      });
    }
    // A confirmed order that was closed afterwards: its bookings were cancelled.
    if (CLOSED_STATUSES.includes(raw.status)) {
      const at = iso(raw.cancelledAt ?? raw.expiredAt, fallback);
      for (const [key, account, amountPaise] of accounts) {
        list.push({
          ...base,
          id: `order_${orderId}_reverse_${key}`,
          kind: 'reversal',
          account,
          amountPaise: -amountPaise,
          createdAt: at,
        });
      }
    }
  }
  return list;
}

/** Entries the change from `beforeRaw` to `afterRaw` adds. */
export function diffEntries(orderId, beforeRaw, afterRaw) {
  const had = new Set(orderEntries(orderId, beforeRaw).map((e) => e.id));
  return orderEntries(orderId, afterRaw).filter((e) => !had.has(e.id));
}
