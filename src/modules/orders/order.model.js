/**
 * `orders/{orderId}`: a turf booking being paid through the Orders API (POST /api/orders),
 * created from the player's cart. One document per order; the payers are the embedded
 * `shares` array (FULL: one share, the player; SPLIT: the organizer at index 0, then the
 * teammates). Each share has its own Razorpay order.
 *
 * Order status (stored lower-case, like every other status in this database):
 *
 *   pending_payment ──payment.captured──▶ confirmed                       (FULL)
 *        │  ▲
 *        │  └──────retry succeeds──────┐
 *        └─payment.failed──▶ failed ───┘   (the hold stays; the player can pay again)
 *
 *   pending_split ──every share authorized → server captures all──▶ confirmed   (SPLIT)
 *
 *   any unpaid status ──DELETE──▶ cancelled      ──hold expired──▶ expired
 *   cancelled / expired / confirmed-then-cancelled with captured money ──▶ refund_initiated
 *   refund_initiated ──refund.processed (every refund)──▶ refunded
 *
 * Share status: pending → authorized → captured, or failed (retry allowed), cancelled, expired.
 * An authorized SPLIT share the order does not use (closed, late, duplicate) is captured and
 * refunded straight away (order-lifecycle.js releaseAuthorized): Razorpay would only release
 * it days later.
 *
 * Group bookings (splitChannel "payment_link", POST /api/orders/group): a SPLIT order whose
 * members each pay through their own Razorpay Payment Link. Link payments are captured by
 * Razorpay straight away (share: pending → captured); the order is confirmed (slots BOOKED)
 * only when every share is captured before holdExpiresAt. Otherwise it is closed (all or
 * nothing): open links cancelled, slot holds removed, every captured share refunded.
 *
 * Refund status of a captured share once its order is closed:
 *   (none) ──claimed──▶ pending ──Razorpay accepted──▶ initiated ──webhook / API──▶ processed
 *                                                         └──────────────────────▶ failed ─▶ retried
 */
import { z } from 'zod';

import { fields } from '#src/core/db/fields.js';

export const ORDER_STATUS = Object.freeze({
  PENDING_PAYMENT: 'pending_payment',
  PENDING_SPLIT: 'pending_split',
  CONFIRMED: 'confirmed',
  FAILED: 'failed',
  CANCELLED: 'cancelled',
  EXPIRED: 'expired',
  REFUND_INITIATED: 'refund_initiated',
  REFUNDED: 'refunded',
});

export const PAYMENT_MODE = Object.freeze({ FULL: 'full', SPLIT: 'split' });

/** SPLIT only: how the members pay. */
export const SPLIT_CHANNEL = Object.freeze({
  CHECKOUT: 'checkout', // POST /api/orders: organizer Checkout (manual capture), teammates Payment Links
  PAYMENT_LINK: 'payment_link', // Razorpay Payment Link per member (POST /api/orders/group)
});

export const SHARE_STATUS = Object.freeze({
  PENDING: 'pending',
  AUTHORIZED: 'authorized',
  CAPTURED: 'captured',
  FAILED: 'failed',
  CANCELLED: 'cancelled',
  EXPIRED: 'expired',
});

export const REFUND_STATUS = Object.freeze({
  PENDING: 'pending', // claimed: a refund request is being sent to Razorpay
  INITIATED: 'initiated', // Razorpay accepted the refund; not complete yet
  PROCESSED: 'processed',
  FAILED: 'failed',
});

/** SPLIT only: progress of the server-side capture of all authorized shares. */
export const CAPTURE_STATE = Object.freeze({
  IN_PROGRESS: 'in_progress',
  PARTIAL: 'partial', // some captures failed; retried by the sweeper until captureExpiresAt
  DONE: 'done',
});

/** Statuses in which a payment can still complete the order. */
export const PAYABLE_STATUSES = Object.freeze([
  ORDER_STATUS.PENDING_PAYMENT,
  ORDER_STATUS.PENDING_SPLIT,
  ORDER_STATUS.FAILED,
]);

/** Final statuses for an order that never became (or stopped being) a booking. */
export const CLOSED_STATUSES = Object.freeze([
  ORDER_STATUS.CANCELLED,
  ORDER_STATUS.EXPIRED,
  ORDER_STATUS.REFUND_INITIATED,
  ORDER_STATUS.REFUNDED,
]);

const shareReadSchema = z.object({
  index: fields.number(),
  role: fields.string(),
  name: fields.string(),
  phone: fields.string(),
  email: fields.string(),
  uid: fields.string(),
  amountPaise: fields.number(),
  status: fields.lower(),
  razorpayOrderId: fields.string(),
  razorpayPaymentId: fields.string(),
  authorizedAmountPaise: fields.number(),
  authorizedAt: fields.date(),
  capturedAt: fields.date(),
  captureAttempts: fields.number(),
  captureError: fields.string(),
  failureReason: fields.string(),
  failedAt: fields.date(),
  uncapturedPaymentIds: fields.stringArray(),
  releasedPaymentIds: fields.stringArray(),
  releaseAttempts: fields.map(),
  releaseClaimedAt: fields.map(),
  releaseError: fields.string(),
  refundId: fields.string(),
  refundStatus: fields.lower(),
  refundError: fields.string(),
  refundAttempts: fields.number(),
  refundAmountPaise: fields.number(),
  refundInitiatedAt: fields.date(),
  refundCheckedAt: fields.date(),
  refundedAt: fields.date(),
  failedRefundIds: fields.stringArray(),
  paymentLinkId: fields.string(),
  paymentLinkUrl: fields.string(),
  paymentLinkStatus: fields.lower(),
  paidLate: fields.boolean(),
});

const orderReadSchema = z.object({
  userUid: fields.string(),
  paymentMode: fields.lower(),
  status: fields.lower(),
  open: fields.boolean(),
  turfId: fields.string(),
  turfName: fields.string(),
  sport: fields.string(),
  format: fields.string(),
  bookingDate: fields.string(),
  daySlot: fields.string(),
  monthSlot: fields.string(),
  timeSlots: fields.stringArray(),
  userDetails: fields.map(),
  pricing: fields.map(),
  amountPaise: fields.number(),
  currency: fields.string(),
  discountHoldRef: fields.string(),
  discountRequest: fields.map(),
  splitGroupId: fields.string(),
  splitLink: fields.string(),
  splitChannel: fields.lower(),
  shares: fields.array().transform((list) => list.map((s) => shareReadSchema.parse(s ?? {}))),
  captureState: fields.lower(),
  captureStartedAt: fields.date(),
  holdExpiresAt: fields.date(),
  captureExpiresAt: fields.date(),
  confirmedAt: fields.date(),
  cancelledAt: fields.date(),
  cancelReason: fields.string(),
  expiredAt: fields.date(),
  failureReason: fields.string(),
  settlement: fields.map(),
  createdAt: fields.date(),
  updatedAt: fields.date(),
});

export const normalizeOrder = (data) => orderReadSchema.parse(data);

const iso = z.string().min(1);
const nullableIso = iso.nullable();

export const shareWriteSchema = z
  .object({
    index: z.number().int().min(0),
    role: z.enum(['organizer', 'teammate']),
    name: z.string().trim().min(1),
    phone: z.string(),
    email: z.string().nullable(),
    uid: z.string().nullable(),
    amountPaise: z.number().int().min(100), // Razorpay minimum: ₹1
    status: z.enum(Object.values(SHARE_STATUS)),
    // Payment Link shares: null until paid (Razorpay creates the order when the link is used).
    razorpayOrderId: z.string().min(1).nullable(),
    razorpayPaymentId: z.string().nullable(),
    authorizedAmountPaise: z.number().int().nullable(),
    authorizedAt: nullableIso,
    capturedAt: nullableIso,
    captureAttempts: z.number().int().nonnegative(),
    captureError: z.string().nullable(),
    failureReason: z.string().nullable(),
    failedAt: nullableIso,
    failedPaymentIds: z.array(z.string()),
    // Authorized payments the order does not use (late, duplicate, wrong amount, or the
    // share's own payment when the order closed): SPLIT captures and refunds each one
    // (order-lifecycle.js releaseAuthorized).
    uncapturedPaymentIds: z.array(z.string()),
    // Optional (older shares do not have them): release progress per payment id.
    releasedPaymentIds: z.array(z.string()).optional(), // captured + refund requested, or done
    releaseAttempts: z.record(z.string(), z.number().int().nonnegative()).optional(),
    releaseClaimedAt: z.record(z.string(), iso).optional(), // a run is releasing it
    releaseError: z.string().nullable().optional(),
    refundId: z.string().nullable(),
    refundStatus: z.enum(Object.values(REFUND_STATUS)).nullable(),
    refundError: z.string().nullable(),
    refundAttempts: z.number().int().nonnegative(),
    refundedAt: nullableIso,
    // Optional: shares written before group bookings existed do not have them.
    refundAmountPaise: z.number().int().positive().nullable().optional(),
    refundInitiatedAt: nullableIso.optional(), // Razorpay accepted the refund
    refundClaimedAt: nullableIso.optional(), // last refund attempt started (retry backoff)
    refundCheckedAt: nullableIso.optional(), // last status check with Razorpay
    failedRefundIds: z.array(z.string()).optional(), // refunds Razorpay reported as failed
    paymentLinkId: z.string().min(1).nullable().optional(),
    paymentLinkUrl: z.string().min(1).nullable().optional(),
    paymentLinkStatus: z.string().min(1).nullable().optional(), // created | paid | cancelled | expired
    // An auto-captured payment (link or the organizer's) made after the deadline: the order
    // can never be confirmed with it, it is refunded when the order expires.
    paidLate: z.boolean().optional(),
  })
  .strict();

const userDetailsSchema = z
  .object({ fullName: z.string().min(1), email: z.string(), phone: z.string() })
  .strict();

const settlementSchema = z
  .object({
    paymentId: z.string().min(1),
    pointsRedeemed: z.number().int().nonnegative(),
    pointsCredited: z.number().int().nonnegative(),
    couponCode: z.string().nullable(),
    couponDiscount: z.number().nonnegative(),
    reverted: z.boolean(),
  })
  .strict();

export const orderWriteSchema = z
  .object({
    userUid: z.string().min(1),
    cartId: z.string().min(1).nullable(), // null: created without a cart (older app checkout)
    paymentMode: z.enum(Object.values(PAYMENT_MODE)),
    status: z.enum(Object.values(ORDER_STATUS)),
    open: z.boolean(), // true while the sweeper may still have work (expiry, capture, refund)
    turfId: z.string().min(1),
    turfName: z.string(),
    sport: z.string().nullable(),
    format: z.string().nullable(),
    bookingDate: z.string().nullable(),
    daySlot: z.string().min(1),
    monthSlot: z.string().min(1),
    timeSlots: z.array(z.string().min(1)).min(1),
    userDetails: userDetailsSchema,
    pricing: z.looseObject({
      basePrice: z.number(),
      total: z.number().positive(),
      pointsToRedeem: z.number().int().nonnegative(),
      couponDiscount: z.number().nonnegative(),
    }),
    amountPaise: z.number().int().min(100),
    currency: z.string().min(1),
    discountHoldRef: z.string().min(1),
    // What the player asked for (cart): a repeat of the same checkout resumes this order.
    // Missing on orders created before it existed (they are never resumed).
    discountRequest: z
      .object({
        couponCode: z.string().nullable(),
        pointsToUse: z.number().int().nonnegative().nullable(),
        redeemPoints: z.boolean(),
      })
      .strict()
      .optional(),
    splitGroupId: z.string().nullable(),
    splitLink: z.string().nullable(),
    splitChannel: z.enum(Object.values(SPLIT_CHANNEL)).nullable().optional(),
    shares: z.array(shareWriteSchema).min(1),
    // Empty for a group booking until its links are paid (each link payment adds its order).
    razorpayOrderIds: z.array(z.string().min(1)),
    paymentLinkIds: z.array(z.string().min(1)).optional(), // group bookings: webhook lookup
    razorpayPaymentIds: z.array(z.string().min(1)),
    captureState: z.enum(Object.values(CAPTURE_STATE)).nullable(),
    captureStartedAt: nullableIso,
    holdExpiresAt: iso,
    captureExpiresAt: iso,
    confirmedAt: nullableIso,
    cancelledAt: nullableIso,
    cancelReason: z.string().nullable(),
    expiredAt: nullableIso,
    failureReason: z.string().nullable(),
    settlement: settlementSchema.nullable(),
    createdAt: iso,
    updatedAt: iso,
  })
  .strict();

/** Fields that change after creation. */
export const orderUpdateSchema = orderWriteSchema
  .pick({
    status: true,
    open: true,
    shares: true,
    razorpayOrderIds: true,
    razorpayPaymentIds: true,
    captureState: true,
    captureStartedAt: true,
    confirmedAt: true,
    cancelledAt: true,
    cancelReason: true,
    expiredAt: true,
    failureReason: true,
    settlement: true,
    updatedAt: true,
  })
  .partial()
  .strict();

/** A new share with every field set (the write schema is strict). */
export function newShare({
  index,
  role,
  name,
  phone,
  email,
  uid,
  amountPaise,
  razorpayOrderId = null,
  paymentLink = null,
}) {
  return {
    index,
    role,
    name,
    phone,
    email: email ?? null,
    uid: uid ?? null,
    amountPaise,
    status: SHARE_STATUS.PENDING,
    razorpayOrderId,
    razorpayPaymentId: null,
    authorizedAmountPaise: null,
    authorizedAt: null,
    capturedAt: null,
    captureAttempts: 0,
    captureError: null,
    failureReason: null,
    failedAt: null,
    failedPaymentIds: [],
    uncapturedPaymentIds: [],
    refundId: null,
    refundStatus: null,
    refundError: null,
    refundAttempts: 0,
    refundedAt: null,
    ...(paymentLink && {
      refundAmountPaise: null,
      refundInitiatedAt: null,
      refundClaimedAt: null,
      refundCheckedAt: null,
      failedRefundIds: [],
      paymentLinkId: paymentLink.id,
      paymentLinkUrl: paymentLink.url,
      paymentLinkStatus: paymentLink.status ?? 'created',
    }),
  };
}

/** A group booking: a SPLIT order paid through one Razorpay Payment Link per member. */
export const isLinkGroup = (order) =>
  (order?.splitChannel ?? order?.raw?.splitChannel) === SPLIT_CHANNEL.PAYMENT_LINK;

/**
 * Some member pays through a Razorpay Payment Link: every member of a group booking, the
 * teammates of a Split 'n Pay order (the organizer pays through Checkout).
 */
export const hasPaymentLinks = (order) =>
  (order?.raw?.shares ?? order?.shares ?? []).some((s) => Boolean(s?.paymentLinkId));
