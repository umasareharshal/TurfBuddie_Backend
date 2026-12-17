import { z } from 'zod';

import { slotDayFields, timeSlotsField } from '#src/modules/payments/payments.schema.js';
import { lastTenDigits } from '#src/modules/users/phone.js';

export const MAX_SPLIT = 30;

const indianMobile = z
  .string()
  .trim()
  .max(20)
  .refine((v) => /^[6-9]\d{9}$/.test(lastTenDigits(v)), 'Enter a valid 10-digit mobile number')
  .transform((v) => lastTenDigits(v));

const optionalEmail = z.preprocess(
  (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
  z.email('Enter a valid email').max(200).optional(),
);

const userDetails = z.object({
  fullName: z.string().trim().min(1, 'fullName is required').max(100),
  email: z.email('Enter a valid email').max(200),
  phone: indianMobile,
});

const participant = z.object({
  name: z.string().trim().min(1, 'Every teammate needs a name').max(50),
  phone: indianMobile,
  email: optionalEmail,
});

/**
 * POST /api/orders. The booking (turf, slots, coupon, points) comes from the caller's cart;
 * the body only says who pays and how. `fullName` / `email` / `phone` may also be sent at the
 * top level instead of in `userDetails`. `cartId` and `userUid` are optional and, when sent,
 * must be the caller's (one cart per user: cartId = uid).
 */
export const createOrderBody = z.preprocess(
  (body) => {
    if (!body || typeof body !== 'object' || body.userDetails) return body;
    const { fullName, email, phone, ...rest } = body;
    return fullName || email || phone ? { ...rest, userDetails: { fullName, email, phone } } : body;
  },
  z
    .object({
      cartId: z.string().trim().min(1).max(128).optional(),
      userUid: z.string().trim().min(1).max(128).optional(),
      userDetails,
      paymentMode: z.preprocess(
        (v) => (typeof v === 'string' ? v.trim().toUpperCase() : v),
        z.enum(['FULL', 'SPLIT'], 'paymentMode must be FULL or SPLIT'),
      ),
      splitCount: z.number().int().min(2).max(MAX_SPLIT).optional(),
      participants: z
        .array(participant)
        .max(MAX_SPLIT - 1)
        .optional(),
    })
    .superRefine((b, ctx) => {
      if (b.paymentMode === 'FULL') {
        if (b.splitCount !== undefined || b.participants?.length) {
          ctx.addIssue({
            code: 'custom',
            path: ['paymentMode'],
            message: 'splitCount and participants are only for paymentMode SPLIT',
          });
        }
        return;
      }
      if (b.splitCount === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['splitCount'],
          message: `splitCount (2 to ${MAX_SPLIT}) is required for SPLIT`,
        });
        return;
      }
      const teammates = b.participants ?? [];
      if (teammates.length !== b.splitCount - 1) {
        ctx.addIssue({
          code: 'custom',
          path: ['participants'],
          message: `Add ${b.splitCount - 1} teammate(s) for a split between ${b.splitCount}`,
        });
        return;
      }
      const phones = [b.userDetails.phone, ...teammates.map((t) => t.phone)];
      if (new Set(phones).size !== phones.length) {
        ctx.addIssue({
          code: 'custom',
          path: ['participants'],
          message: 'Each person in the split needs a different phone number',
        });
      }
    }),
);

export const orderParams = z.object({ orderId: z.string().trim().min(1).max(64) });
export const splitGroupParams = z.object({ splitGroupId: z.string().trim().min(1).max(64) });

export const cancelOrderBody = z
  .object({ reason: z.string().trim().max(200).optional() })
  .optional();

const groupMember = z.object({
  name: z.string().trim().min(1, 'Every member needs a name').max(50),
  phone: indianMobile,
  email: z.email('Enter a valid email for every member').max(200),
  // Optional: the organizer's own split (rupees, paise allowed). Either every member has an
  // amount (they must add up to the booking total exactly) or none (equal shares).
  amount: z.number().positive().max(1_000_000).multipleOf(0.01).optional(),
});

/** Sport / format chosen in the slot picker; "" and null mean none. */
const optionText = (max) =>
  z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? null : v),
    z.string().trim().min(1).max(max).nullable().optional(),
  );

/**
 * POST /api/orders/group. `members[0]` is the organizer (the logged-in user). The booking is
 * the body's selection (turfId + timeSlots + date or daySlot / monthSlot) or, without turfId,
 * the caller's cart. The server prices it and splits the total.
 */
export const createGroupBody = z
  .object({
    members: z.array(groupMember).min(2, 'A group booking needs at least 2 members').max(MAX_SPLIT),
    turfId: z.string().trim().min(1).max(128).optional(),
    timeSlots: timeSlotsField.optional(),
    ...slotDayFields,
    sport: optionText(40),
    format: optionText(20),
    couponCode: z.preprocess(
      (v) => (typeof v === 'string' && v.trim() === '' ? null : v),
      z
        .string()
        .trim()
        .regex(/^[A-Za-z0-9_-]{3,30}$/, 'Invalid coupon code')
        .nullable()
        .optional(),
    ),
    pointsToUse: z.number().int().min(0).max(10_000_000).optional(),
    redeemPoints: z.boolean().optional(),
  })
  .superRefine((b, ctx) => {
    if (b.turfId && !b.timeSlots) {
      ctx.addIssue({ code: 'custom', path: ['timeSlots'], message: 'timeSlots is required' });
    }
    if (b.turfId && !b.date && !b.monthSlot) {
      ctx.addIssue({
        code: 'custom',
        path: ['date'],
        message: 'date (YYYY-MM-DD) or daySlot + monthSlot is required',
      });
    }
    const phones = b.members.map((m) => m.phone);
    phones.forEach((phone, i) => {
      if (phones.indexOf(phone) !== i) {
        ctx.addIssue({
          code: 'custom',
          path: ['members', i, 'phone'],
          message: 'Each member needs a different phone number',
        });
      }
    });
    const emails = b.members.map((m) => m.email.toLowerCase());
    emails.forEach((email, i) => {
      if (emails.indexOf(email) !== i) {
        ctx.addIssue({
          code: 'custom',
          path: ['members', i, 'email'],
          message: 'Each member needs a different email address',
        });
      }
    });
    const withAmount = b.members.filter((m) => m.amount !== undefined).length;
    if (withAmount && withAmount !== b.members.length) {
      ctx.addIssue({
        code: 'custom',
        path: ['members'],
        message: 'Give every member an amount, or none (equal shares)',
      });
    }
  });

/** :groupBookingId (GRP...; the order id also works). */
export const groupParams = z.object({
  groupBookingId: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(/^[A-Za-z0-9_-]+$/),
});

export const refundListQuery = z.object({
  attention: z.enum(['true', 'false']).optional(),
});
