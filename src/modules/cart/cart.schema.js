import { z } from 'zod';

import {
  discountFields,
  slotDayFields,
  timeSlotsField,
} from '#src/modules/payments/payments.schema.js';

const isoDate = z
  .string()
  .trim()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'bookingDate must be YYYY-MM-DD');

/**
 * POST /api/cart. The booking selection from the slot picker. The day can be sent as
 * `bookingDate` / `date` (YYYY-MM-DD) or as `monthSlot` + `daySlot`; when both are sent they
 * must agree. `turfName`, `userUid`, `pricePerSlot` and `subtotal` are accepted but never
 * trusted: the name and prices come from the turf, the user from the login token.
 */
export const addToCartBody = z.object({
  turfId: z.string().trim().min(1).max(128),
  turfName: z.string().trim().max(200).optional(),
  userUid: z.string().trim().max(128).optional(),
  sport: z.string().trim().min(1).max(40).optional(),
  format: z.string().trim().min(1).max(20).optional(),
  bookingDate: isoDate.optional(),
  ...slotDayFields,
  timeSlots: timeSlotsField,
  slotCount: z.number().int().min(1).max(24).optional(),
  pricePerSlot: z.number().nonnegative().optional(),
  subtotal: z.number().nonnegative().optional(),
  ...discountFields,
});

/**
 * PATCH /api/cart. Apply / change / remove the coupon (`couponCode: null` or "" removes it)
 * and choose the points: `pointsToUse` (exact), or `redeemPoints` true (max) / false (none).
 */
export const updateCartBody = z
  .object(discountFields)
  .refine((b) => Object.values(b).some((v) => v !== undefined), {
    message: 'Send couponCode, pointsToUse or redeemPoints',
  });
