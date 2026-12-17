/**
 * `orders/{orderId}` (see order.model.js). All lookups are single-field queries, so no
 * composite index is needed: by owner, by split group, by Razorpay order / payment id /
 * payment link id (array-contains), by status, and the open orders the sweeper works on.
 */
import { fromQuery, fromSnapshot } from '#src/core/db/entity.js';
import { readDoc, readQuery, setDoc, updateDoc } from '#src/core/db/transaction.js';
import { validateWrite } from '#src/core/db/write-validation.js';
import { COLLECTIONS, collection } from '#src/infrastructure/collections.js';

import { normalizeOrder, orderUpdateSchema, orderWriteSchema } from './order.model.js';

const orders = () => collection(COLLECTIONS.ORDERS);
const newestFirst = (a, b) => (b.createdAt?.getTime() ?? 0) - (a.createdAt?.getTime() ?? 0);

async function first(query, tx) {
  const [order] = fromQuery(await readQuery(query.limit(1), tx), normalizeOrder);
  return order ?? null;
}

export const ordersRepository = {
  /** A new auto id (no write). */
  newId: () => orders().doc().id,

  async findById(orderId, { tx } = {}) {
    return fromSnapshot(await readDoc(orders().doc(orderId), tx), normalizeOrder);
  },

  async findBySplitGroupId(splitGroupId, { tx } = {}) {
    return first(orders().where('splitGroupId', '==', splitGroupId), tx);
  },

  async findByRazorpayOrderId(razorpayOrderId, { tx } = {}) {
    return first(orders().where('razorpayOrderIds', 'array-contains', razorpayOrderId), tx);
  },

  async findByRazorpayPaymentId(paymentId, { tx } = {}) {
    return first(orders().where('razorpayPaymentIds', 'array-contains', paymentId), tx);
  },

  /** A group booking by one of its members' Razorpay Payment Link ids. */
  async findByPaymentLinkId(linkId, { tx } = {}) {
    return first(orders().where('paymentLinkIds', 'array-contains', linkId), tx);
  },

  /** Orders in one status (admin: refunds still in progress), newest first. */
  async listByStatus(status, { limit = 300, tx } = {}) {
    const snap = await readQuery(orders().where('status', '==', status).limit(limit), tx);
    return fromQuery(snap, normalizeOrder).sort(newestFirst);
  },

  /** Orders played on these days ("YYYY-MM-DD", at most 30): booking reminders. */
  async listByBookingDates(dates, { tx } = {}) {
    if (!dates.length) return [];
    const snap = await readQuery(orders().where('bookingDate', 'in', dates.slice(0, 30)), tx);
    return fromQuery(snap, normalizeOrder);
  },

  /** A player's orders, newest first (sorted in memory: no composite index). */
  async listByUser(userUid, { limit = 50, tx } = {}) {
    const snap = await readQuery(orders().where('userUid', '==', userUid), tx);
    return fromQuery(snap, normalizeOrder).sort(newestFirst).slice(0, limit);
  },

  /** Orders the sweeper may still have to expire, capture or refund. */
  async listOpen({ limit = 300, tx } = {}) {
    return fromQuery(
      await readQuery(orders().where('open', '==', true).limit(limit), tx),
      normalizeOrder,
    );
  },

  async create(orderId, data, { tx } = {}) {
    const valid = validateWrite(orderWriteSchema, data, 'order');
    await setDoc(orders().doc(orderId), valid, tx);
    return orderId;
  },

  async update(orderId, patch, { tx } = {}) {
    const valid = validateWrite(orderUpdateSchema, patch, 'order update');
    await updateDoc(orders().doc(orderId), valid, tx);
  },
};
