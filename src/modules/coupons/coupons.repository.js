/**
 * `Coupons/{CODE}` and `couponRedemptions/{ref}` (one document per confirmed use, keyed by
 * the hold ref, e.g. "booking_order_X" or "split_<groupId>").
 */
import { FieldValue } from 'firebase-admin/firestore';

import { fromSnapshot } from '#src/core/db/entity.js';
import { deleteDoc, readDoc, readQuery, setDoc, updateDoc } from '#src/core/db/transaction.js';
import { validateWrite } from '#src/core/db/write-validation.js';
import { COLLECTIONS, collection } from '#src/infrastructure/collections.js';

import {
  COUPON_CODE_PATTERN,
  couponRedemptionWriteSchema,
  normalizeCoupon,
  normalizeCouponCode,
} from './coupon.model.js';

const coupons = () => collection(COLLECTIONS.COUPONS);
const redemptions = () => collection(COLLECTIONS.COUPON_REDEMPTIONS);

export const couponsRepository = {
  /** Coupon by code (any case), or null. Codes that cannot be a document id are unknown. */
  async findByCode(code, { tx } = {}) {
    const id = normalizeCouponCode(code);
    if (!COUPON_CODE_PATTERN.test(id)) return null;
    return fromSnapshot(await readDoc(coupons().doc(id), tx), normalizeCoupon);
  },

  /** Confirmed uses of a coupon by one player. Equality-only query: no composite index. */
  async countRedemptions(code, userUid, { tx } = {}) {
    const query = redemptions()
      .where('code', '==', normalizeCouponCode(code))
      .where('userUid', '==', userUid);
    return (await readQuery(query, tx)).size;
  },

  /** Replaces the coupon's reservations (see payments/holds.js). */
  async setHolds(code, holds, { tx } = {}) {
    await updateDoc(coupons().doc(normalizeCouponCode(code)), { holds }, tx);
  },

  /** Records a confirmed use: usedCount + 1, the new holds and a redemption document. */
  async redeem(code, { holds, redemption }, { tx } = {}) {
    const id = normalizeCouponCode(code);
    const valid = validateWrite(
      couponRedemptionWriteSchema,
      { ...redemption, code: id },
      'coupon redemption',
    );
    await updateDoc(coupons().doc(id), { holds, usedCount: FieldValue.increment(1) }, tx);
    await setDoc(
      redemptions().doc(valid.ref),
      { ...valid, redeemedAt: FieldValue.serverTimestamp() },
      tx,
    );
  },

  /**
   * Undoes a confirmed use (the booking was cancelled and refunded): usedCount - 1 and the
   * redemption document keyed by `ref` is deleted, so the player can use the coupon again.
   */
  async unredeem(code, ref, { tx } = {}) {
    const id = normalizeCouponCode(code);
    await updateDoc(coupons().doc(id), { usedCount: FieldValue.increment(-1) }, tx);
    await deleteDoc(redemptions().doc(ref), tx);
  },
};
