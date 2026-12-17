import { z } from 'zod';

const text = (max = 100) => z.string().trim().max(max);

export const timeSlotsField = z.array(z.string().trim().min(1).max(40)).min(1).max(24);

export const slotDayFields = {
  date: z.string().trim().optional(), // YYYY-MM-DD (Android)
  daySlot: text(20).optional(), // "Friday" (web app)
  monthSlot: text(20).optional(), // "23 May" (web app)
};

/** Optional coupon code; "" and null mean "no coupon". Case-insensitive. */
export const couponCodeField = z.preprocess(
  (v) => (typeof v === 'string' && v.trim() === '' ? null : v),
  z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9_-]{3,30}$/, 'Invalid coupon code')
    .nullable()
    .optional(),
);

/** Exact number of loyalty points to use (2 points = ₹1). */
export const pointsToUseField = z.number().int().min(0).max(10_000_000).optional();

/** Discount fields shared by checkout, split groups and the cart. */
export const discountFields = {
  couponCode: couponCodeField,
  pointsToUse: pointsToUseField,
  redeemPoints: z.boolean().optional(), // true = use as many points as the booking allows
};
