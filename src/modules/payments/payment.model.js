/**
 * `payments/{paymentId}`: one document per payment attempt, whatever it pays for.
 *
 * Status (only changed through `assertTransition`):
 *
 *   created ──┬─> fulfilled ──> partially_refunded ──> refunded
 *             ├─> rejected ───────────────────────────> refunded     (auto refund)
 *             ├─> expired ──> fulfilled | rejected                    (paid late)
 *             │     (also when the payer cancels the checkout: cancelledAt is set)
 *             └─> failed                                              (no gateway order)
 *
 *   fulfilled: the money was captured and the purpose (booking, share...) was granted
 *   rejected:  the money was captured but the purpose could not be granted (slot taken, group
 *              closed, duplicate) -> a full refund is requested in the same transaction
 *
 * Refunds live in `refunds[]` (an outbox): written first, sent to the gateway after the
 * transaction, retried by the payments job until processed:
 *
 *   requested -> processing -> initiated (gateway accepted) -> processed
 *        ^            |                                      \-> failed  (admin needed)
 *        └────────────┘  (error: retry later)
 */
import { z } from 'zod';

import { fields } from '#src/core/db/fields.js';

export const PAYMENT_STATUS = Object.freeze({
  CREATED: 'created',
  FULFILLED: 'fulfilled',
  REJECTED: 'rejected',
  EXPIRED: 'expired',
  FAILED: 'failed',
  PARTIALLY_REFUNDED: 'partially_refunded',
  REFUNDED: 'refunded',
});

const S = PAYMENT_STATUS;
const TRANSITIONS = Object.freeze({
  [S.CREATED]: [S.FULFILLED, S.REJECTED, S.EXPIRED, S.FAILED],
  [S.EXPIRED]: [S.FULFILLED, S.REJECTED],
  [S.FAILED]: [],
  [S.FULFILLED]: [S.PARTIALLY_REFUNDED, S.REFUNDED],
  [S.PARTIALLY_REFUNDED]: [S.PARTIALLY_REFUNDED, S.REFUNDED],
  [S.REJECTED]: [S.REFUNDED],
  [S.REFUNDED]: [],
});

/** Statuses in which money has been captured from the customer. */
export const PAID_STATUSES = Object.freeze([
  S.FULFILLED,
  S.REJECTED,
  S.PARTIALLY_REFUNDED,
  S.REFUNDED,
]);

/** Statuses in which a captured payment may still arrive and be processed. */
export const AWAITING_CAPTURE_STATUSES = Object.freeze([S.CREATED, S.EXPIRED]);

export class InvalidTransitionError extends Error {
  constructor(from, to) {
    super(`Payment cannot go from "${from}" to "${to}"`);
    this.name = 'InvalidTransitionError';
  }
}

export const canTransition = (from, to) => (TRANSITIONS[from] ?? []).includes(to);

export function assertTransition(from, to) {
  if (!canTransition(from, to)) throw new InvalidTransitionError(from, to);
}

export const REFUND_STATUS = Object.freeze({
  REQUESTED: 'requested',
  PROCESSING: 'processing',
  INITIATED: 'initiated',
  PROCESSED: 'processed',
  FAILED: 'failed',
});

/** Refunds still being worked on (the job looks at these). */
export const OPEN_REFUND_STATUSES = Object.freeze([
  REFUND_STATUS.REQUESTED,
  REFUND_STATUS.PROCESSING,
  REFUND_STATUS.INITIATED,
]);

/** Refunds that count against the refundable amount (everything except a given-up one). */
export const isCountedRefund = (refund) => refund.status !== REFUND_STATUS.FAILED;

/** What a payment is for; each has a handler registered in ./purposes.js. */
export const PAYMENT_PURPOSE = Object.freeze({
  TURF_BOOKING: 'turf_booking',
  SPLIT_SHARE: 'split_share',
  TOURNAMENT_REGISTRATION: 'tournament_registration',
  COACHING_TRIAL: 'coaching_trial',
  COACHING_PLAN: 'coaching_plan',
});

// ------------------------------------------------------------------ schemas

const paise = () => z.number().int().nonnegative();
const isoDate = () => z.iso.datetime();

/** How the amount splits between the platform and the payee (turf owner, coach...). */
export const breakdownSchema = z
  .object({
    basePaise: paise(),
    discountPaise: paise().default(0),
    platformFeePaise: paise().default(0),
    commissionPaise: paise().default(0),
    payeeSharePaise: paise().default(0),
    payee: z
      .object({ type: z.enum(['turf_owner', 'coach', 'platform']), id: z.string().min(1) })
      .strict()
      .optional(),
    /**
     * How a refund changes the split. Missing: only the customer entry is reversed (payee
     * recovery decided elsewhere). "proportional": platform fee, commission and payee share are
     * reversed in proportion to the amount refunded (a full refund nets everything to 0).
     */
    refundSplit: z.enum(['proportional']).optional(),
  })
  .strict();

export const refundSchema = z
  .object({
    refundId: z.string().min(1),
    gatewayPaymentId: z.string().min(1),
    amountPaise: z.number().int().positive(),
    reason: z.string().min(1).max(250),
    initiatedBy: z.string().min(1), // "system" or an admin / user uid
    instant: z.boolean(),
    status: z.enum(Object.values(REFUND_STATUS)),
    gatewayRefundId: z.string().nullable(),
    attempts: z.number().int().nonnegative(),
    nextAttemptAt: isoDate().nullable(),
    lastError: z.string().max(500).nullable(),
    requestedAt: isoDate(),
    updatedAt: isoDate(),
  })
  .strict();

const failedAttemptSchema = z
  .object({
    gatewayPaymentId: z.string().min(1),
    reason: z.string().max(500).nullable(),
    at: isoDate(),
  })
  .strict();

export const paymentWriteSchema = z
  .object({
    purpose: z.enum(Object.values(PAYMENT_PURPOSE)),
    referenceId: z.string().min(1),
    referenceSubId: z.string().min(1).nullable(),
    userUid: z.string().min(1).nullable(),
    amountPaise: z.number().int().min(100), // gateways need at least ₹1
    currency: z.string().length(3),
    breakdown: breakdownSchema,
    metadata: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])),
    gateway: z.string().min(1),
    gatewayOrderId: z.string().nullable(),
    gatewayPaymentId: z.string().nullable(),
    status: z.enum(Object.values(PAYMENT_STATUS)),
    rejectReason: z.string().max(250).nullable(),
    failedAttempts: z.array(failedAttemptSchema),
    refunds: z.array(refundSchema),
    refundedPaise: paise(),
    hasOpenRefund: z.boolean(),
    expiresAt: isoDate(),
    paidAt: isoDate().nullable(),
    gatewayCheckedAt: isoDate().nullable().optional(), // last status check with the gateway
    cancelledAt: isoDate().nullable().optional(), // the payer closed the checkout without paying
    createdAt: isoDate(),
    updatedAt: isoDate(),
  })
  .strict();

export const paymentUpdateSchema = paymentWriteSchema
  .pick({
    gatewayOrderId: true,
    gatewayPaymentId: true,
    status: true,
    rejectReason: true,
    failedAttempts: true,
    refunds: true,
    refundedPaise: true,
    hasOpenRefund: true,
    paidAt: true,
    gatewayCheckedAt: true,
    cancelledAt: true,
    updatedAt: true,
  })
  .partial()
  .strict();

const paymentReadSchema = z.object({
  purpose: fields.string(),
  referenceId: fields.string(),
  referenceSubId: fields.string(),
  userUid: fields.string(),
  amountPaise: fields.number(),
  currency: fields.string(),
  breakdown: fields.map(),
  metadata: fields.map(),
  gateway: fields.string(),
  gatewayOrderId: fields.string(),
  gatewayPaymentId: fields.string(),
  status: fields.lower(),
  rejectReason: fields.string(),
  failedAttempts: fields.array(),
  refunds: fields.array(),
  refundedPaise: fields.number(),
  hasOpenRefund: fields.boolean(),
  expiresAt: fields.date(),
  paidAt: fields.date(),
  gatewayCheckedAt: fields.date(),
  cancelledAt: fields.date(),
  createdAt: fields.date(),
  updatedAt: fields.date(),
});

export const normalizePayment = (data) => {
  const p = paymentReadSchema.parse(data);
  return {
    ...p,
    metadata: p.metadata ?? {},
    breakdown: p.breakdown ?? {},
    refundedPaise: p.refundedPaise ?? 0,
    hasOpenRefund: p.hasOpenRefund === true,
  };
};

const toIso = (value) => {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
};

/** The view of a payment sent to apps (no gateway internals beyond ids). */
export function publicPayment(payment) {
  return {
    id: payment.id,
    purpose: payment.purpose,
    referenceId: payment.referenceId,
    status: payment.status,
    rejectReason: payment.rejectReason ?? null, // why a paid payment was refunded
    amountPaise: payment.amountPaise,
    currency: payment.currency,
    refundedPaise: payment.refundedPaise,
    refunds: payment.refunds.map((r) => ({
      refundId: r.refundId,
      amountPaise: r.amountPaise,
      status: r.status,
      reason: r.reason,
      requestedAt: r.requestedAt,
    })),
    expiresAt: toIso(payment.expiresAt),
    paidAt: toIso(payment.paidAt),
    cancelledAt: toIso(payment.cancelledAt), // set when the payer cancelled (status expired)
  };
}
