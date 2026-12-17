/**
 * `carts/{uid}`: the player's current booking selection (one cart per player: one turf, one
 * day, one or more slots) with the coupon and points they chose.
 *
 * Only the selection is stored, never a price: every read prices it again on the server
 * (payments/discounts.js). A cart does NOT hold the slots (only a SPLIT order does, see
 * POST /api/orders). The cart is kept for
 * BOOKING_HOLD_MINUTES after its last change (`expiresAt`).
 */
import { z } from 'zod';

import { fields } from '#src/core/db/fields.js';
import { COUPON_CODE_PATTERN } from '#src/modules/coupons/coupon.model.js';

const cartReadSchema = z.object({
  userUid: fields.string(),
  turfId: fields.string(),
  turfName: fields.string(),
  sport: fields.string(),
  format: fields.string(),
  bookingDate: fields.string(), // YYYY-MM-DD when the app sent one
  daySlot: fields.string(),
  monthSlot: fields.string(),
  timeSlots: fields.stringArray(),
  couponCode: fields.string(),
  pointsToUse: fields.number(),
  redeemPoints: fields.boolean(),
  createdAt: fields.date(),
  updatedAt: fields.date(),
  expiresAt: fields.date(),
});

export const normalizeCart = (data) => cartReadSchema.parse(data);

export const cartWriteSchema = z
  .object({
    userUid: z.string().min(1),
    turfId: z.string().min(1),
    turfName: z.string(),
    sport: z.string().nullable(),
    format: z.string().nullable(),
    bookingDate: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .nullable(),
    daySlot: z.string().min(1),
    monthSlot: z.string().regex(/^\d{1,2} [A-Z][a-z]{2}$/),
    timeSlots: z.array(z.string().min(1)).min(1).max(24),
    couponCode: z.string().regex(COUPON_CODE_PATTERN).nullable(),
    pointsToUse: z.number().int().nonnegative().nullable(), // null = not chosen
    redeemPoints: z.boolean(), // true = as many points as the booking allows
    createdAt: z.string(), // ISO strings, like the other checkout documents
    updatedAt: z.string(),
    expiresAt: z.string(),
  })
  .strict();
