/**
 * `Coupons/{CODE}`: discount codes. The document id is the upper-case code.
 *
 *   type            "flat" (value = rupees off) | "percent" (value = % of the slot subtotal)
 *   maxDiscount     optional cap in rupees for percent coupons
 *   minOrderAmount  optional minimum slot subtotal
 *   active          false switches the coupon off
 *   validFrom/validUntil  optional window (Timestamp or ISO string)
 *   usageLimit      optional total number of uses (missing or 0 = unlimited)
 *   perUserLimit    uses per player; missing = 1 (single use per player), 0 = unlimited
 *   turfIds         optional list of turfs the coupon works on (empty = all turfs)
 *   usedCount       confirmed uses (written by the server when a payment is confirmed)
 *   holds           { [ref]: { userUid, expiresAt } } uses reserved by checkouts being paid
 *
 * A use is only counted (usedCount + a `couponRedemptions` document) once the payment is
 * confirmed; see payments/discounts.js.
 */
import { z } from 'zod';

import { fields } from '#src/core/db/fields.js';
import { activeHolds } from '#src/modules/payments/holds.js';

export const COUPON_TYPE = Object.freeze({ FLAT: 'flat', PERCENT: 'percent' });

export const DEFAULT_PER_USER_LIMIT = 1;

/** Codes are case-insensitive: stored and looked up in upper case. */
export const COUPON_CODE_PATTERN = /^[A-Z0-9_-]{3,30}$/;
export const normalizeCouponCode = (code) =>
  String(code ?? '')
    .trim()
    .toUpperCase();

const couponReadSchema = z.object({
  code: fields.string(),
  description: fields.string(),
  type: fields.lower(),
  value: fields.number(),
  maxDiscount: fields.number(),
  minOrderAmount: fields.number(),
  active: fields.boolean(),
  validFrom: fields.date(),
  validUntil: fields.date(),
  usageLimit: fields.number(),
  perUserLimit: fields.number(),
  usedCount: fields.number(),
  turfIds: fields.stringArray(),
  holds: fields.map(),
});

export const normalizeCoupon = (data) => couponReadSchema.parse(data);

export const couponRedemptionWriteSchema = z
  .object({
    code: z.string().regex(COUPON_CODE_PATTERN),
    userUid: z.string().min(1),
    ref: z.string().min(1),
    discount: z.number().nonnegative(),
    turfId: z.string().min(1),
    paymentId: z.string().min(1),
    overLimit: z.boolean().optional(),
  })
  .strict();

/** Rupees off a slot subtotal (whole rupees, never more than the subtotal). */
export function couponDiscountFor(coupon, subtotal) {
  if (!coupon || !(subtotal > 0) || !(coupon.value > 0)) return 0;
  let discount =
    coupon.type === COUPON_TYPE.PERCENT
      ? Math.floor((subtotal * Math.min(coupon.value, 100)) / 100)
      : Math.floor(coupon.value);
  if (coupon.type === COUPON_TYPE.PERCENT && coupon.maxDiscount > 0) {
    discount = Math.min(discount, Math.floor(coupon.maxDiscount));
  }
  return Math.max(0, Math.min(discount, Math.floor(subtotal)));
}

const rupees = (n) => `₹${Number.isInteger(n) ? n : n.toFixed(2)}`;

/**
 * Can `userUid` use `coupon` on this booking right now? Reservations of other checkouts
 * count as uses; the checkout's own reservation (`ref`) does not.
 * @param {ReturnType<typeof normalizeCoupon> | null} coupon
 * @param {{ subtotal: number, turfId: string, userUid: string, userRedemptions: number,
 *           now?: Date, ref?: string | null }} context
 * @returns {{ ok: true, discount: number } | { ok: false, message: string }}
 */
export function evaluateCoupon(coupon, context) {
  const { subtotal, turfId, userUid, userRedemptions = 0, now = new Date(), ref = null } = context;
  const fail = (message) => ({ ok: false, message });

  if (!coupon) return fail('Invalid coupon code');
  if (coupon.active === false) return fail('This coupon is no longer active');
  if (!Object.values(COUPON_TYPE).includes(coupon.type) || !(coupon.value > 0)) {
    return fail('Invalid coupon code');
  }
  if (coupon.validFrom && coupon.validFrom.getTime() > now.getTime()) {
    return fail('This coupon is not active yet');
  }
  if (coupon.validUntil && coupon.validUntil.getTime() < now.getTime()) {
    return fail('This coupon has expired');
  }
  if (coupon.turfIds.length && !coupon.turfIds.includes(turfId)) {
    return fail('This coupon is not valid for this turf');
  }
  if (coupon.minOrderAmount > 0 && subtotal < coupon.minOrderAmount) {
    return fail(`This coupon needs a booking of at least ${rupees(coupon.minOrderAmount)}`);
  }

  const reserved = activeHolds(coupon.holds, now, ref);
  if (coupon.usageLimit > 0 && (coupon.usedCount ?? 0) + reserved.length >= coupon.usageLimit) {
    return fail('This coupon has been fully used');
  }
  const perUserLimit = coupon.perUserLimit ?? DEFAULT_PER_USER_LIMIT;
  const reservedByUser = reserved.filter(([, hold]) => hold.userUid === userUid).length;
  if (perUserLimit > 0 && userRedemptions + reservedByUser >= perUserLimit) {
    return fail(
      reservedByUser > 0
        ? 'This coupon is already applied to another booking you are paying for'
        : 'You have already used this coupon',
    );
  }

  const discount = couponDiscountFor(coupon, subtotal);
  if (discount <= 0) return fail('This coupon gives no discount on this booking');
  return { ok: true, discount };
}
