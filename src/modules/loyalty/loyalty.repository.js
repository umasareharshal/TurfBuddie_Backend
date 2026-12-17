/**
 * Loyalty points: `loyalty_points/{uid}` holds `{ balance }`, and every change is logged in
 * `loyalty_history`. Change both in one transaction (see loyalty service, later).
 */
import { FieldValue } from 'firebase-admin/firestore';

import { fromQuery, fromSnapshot } from '#src/core/db/entity.js';
import { readDoc, readQuery, setDoc } from '#src/core/db/transaction.js';
import { toNumberOrNull } from '#src/core/db/values.js';
import { validateWrite } from '#src/core/db/write-validation.js';
import { COLLECTIONS, collection } from '#src/infrastructure/collections.js';

import { loyaltyHistoryWriteSchema, normalizeLoyaltyHistory } from './loyalty.model.js';

const points = () => collection(COLLECTIONS.LOYALTY_POINTS);
const history = () => collection(COLLECTIONS.LOYALTY_HISTORY);

const newest = (a, b) => (b.timestamp?.getTime() ?? 0) - (a.timestamp?.getTime() ?? 0);

export const loyaltyRepository = {
  /** @returns {Promise<{ exists: boolean, balance: number }>} balance 0 when there is no account */
  async getBalance(userId, { tx } = {}) {
    const snap = await readDoc(points().doc(userId), tx);
    return { exists: snap.exists, balance: toNumberOrNull(snap.data()?.balance) ?? 0 };
  },

  /**
   * Balance plus the points reserved by checkouts being paid (`holds`, see payments/holds.js).
   * @returns {Promise<{ exists: boolean, balance: number, holds: Record<string, object> }>}
   */
  async getAccount(userId, { tx } = {}) {
    const snap = await readDoc(points().doc(userId), tx);
    const data = snap.data() ?? {};
    const holds = data.holds && typeof data.holds === 'object' ? data.holds : {};
    return { exists: snap.exists, balance: toNumberOrNull(data.balance) ?? 0, holds };
  },

  /** Writes the balance and replaces the reservations map (other fields are kept). */
  async saveAccount(userId, { balance, holds }, { tx } = {}) {
    if (!Number.isFinite(balance) || balance < 0) {
      throw new RangeError(`Invalid loyalty balance: ${balance}`);
    }
    await setDoc(points().doc(userId), { balance, holds }, tx, {
      mergeFields: ['balance', 'holds'],
    });
  },

  /** Replaces only the reservations map. */
  async setHolds(userId, holds, { tx } = {}) {
    await setDoc(points().doc(userId), { holds }, tx, { mergeFields: ['holds'] });
  },

  async setBalance(userId, balance, { tx } = {}) {
    if (!Number.isFinite(balance) || balance < 0) {
      throw new RangeError(`Invalid loyalty balance: ${balance}`);
    }
    await setDoc(points().doc(userId), { balance }, tx, { merge: true });
  },

  /** Atomic change without a read (used for referral bonuses). */
  async incrementBalance(userId, amount, { tx } = {}) {
    await setDoc(points().doc(userId), { balance: FieldValue.increment(amount) }, tx, {
      merge: true,
    });
  },

  /** A history entry by id, or null. */
  async findHistoryEntry(id, { tx } = {}) {
    return fromSnapshot(await readDoc(history().doc(id), tx), normalizeLoyaltyHistory);
  },

  /** @returns {Promise<string>} the new history entry id */
  async addHistory(entry, { id, tx } = {}) {
    const valid = validateWrite(loyaltyHistoryWriteSchema, entry, 'loyalty history');
    const ref = id ? history().doc(id) : history().doc();
    await setDoc(ref, { ...valid, timestamp: FieldValue.serverTimestamp() }, tx);
    return ref.id;
  },

  /**
   * A user's history, newest first. Sorted in memory so no composite index
   * (userId + timestamp) is needed; histories are small.
   */
  async listHistory(userId, { tx } = {}) {
    const snap = await readQuery(history().where('userId', '==', userId), tx);
    return fromQuery(snap, normalizeLoyaltyHistory).sort(newest);
  },
};
