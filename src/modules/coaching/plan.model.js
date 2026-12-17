/**
 * Coaching plans (chunk 3a): what a coach sells, who bought it and how the money moves.
 *
 *   coachPlans/{planId}           a coach's plan: group batch (fixed days and time, capacity) or
 *                                 one-to-one (the customer picks weekly slots), price per length
 *   coachEnrollments/{id}         a customer's plan (one student): schedule, dates, status
 *   coachPlanPayments/{id}        one payment for an enrollment (new or renewal), with the price
 *                                 breakdown, the period, and the coach's share (paid by hand).
 *                                 Its money side is `payments/{id}` (same id; payments platform,
 *                                 purpose coaching_plan); older ones have no `payments` document
 *   coachFinances/{coachId}       commission per student per month, trial commission % (admin)
 *
 * Money (agreed with the client): the customer pays the coach's price + a platform fee
 * (COACHING_PLATFORM_FEE_RATE, covers Razorpay's charges). TurfBuddie keeps the platform fee and
 * a fixed commission per student per month (agreed per coach); the rest is owed to the coach,
 * who is paid by hand for now (an admin marks each payment "paid_offline"). Amounts are rupees in documents, paise only
 * where Razorpay needs them (`amountPaise`, `coachSharePaise`).
 *
 * Enrollment lifecycle:
 *
 *   awaiting_payment --paid--> active --end date passed--> ended
 *        |                       \--renewal paid--> active (end date moves on)
 *        \--hold expired--> expired      (a late payment still activates it if the seat is free,
 *                                          otherwise it is refunded)
 *   awaiting_payment --customer cancels--> cancelled
 *
 * A seat (group) or weekly slot (one-to-one) is taken by active enrollments and by
 * awaiting_payment ones until their hold expires.
 */
import { z } from 'zod';

import { fields } from '#src/core/db/fields.js';

import { PRICE_FORMATS, TEACHING_MODES, WEEKDAYS } from './coaching.model.js';
import { FOR_WHOM, SKILL_LEVELS } from './trial.model.js';

export const PLAN_FORMAT = Object.freeze({ GROUP: 'group', ONE_TO_ONE: 'one_to_one' });
export const PLAN_MONTHS = Object.freeze([1, 3, 6, 12]);

export const ENROLLMENT_STATUS = Object.freeze({
  AWAITING_PAYMENT: 'awaiting_payment',
  ACTIVE: 'active',
  ENDED: 'ended',
  CANCELLED: 'cancelled',
  EXPIRED: 'expired',
});

export const PAYMENT_KIND = Object.freeze({ NEW: 'new', RENEWAL: 'renewal' });

export const PLAN_PAYMENT_STATUS = Object.freeze({
  PENDING: 'pending',
  CAPTURED: 'captured',
  EXPIRED: 'expired', // the hold ended without a payment
});

/** Aligned with the Orders API: initiated -> processed | failed (refund.* webhooks). */
export const PLAN_REFUND_STATUS = Object.freeze({
  INITIATED: 'initiated',
  PROCESSED: 'processed',
  FAILED: 'failed',
});

/** The coach's share of a payment, paid by hand by an admin. */
export const TRANSFER_STATUS = Object.freeze({
  NONE: 'none', // owed to the coach (not paid yet)
  PAID_OFFLINE: 'paid_offline', // an admin paid the coach (bank transfer, UPI, cash)
  NOT_NEEDED: 'not_needed', // the whole share was refunded before the coach was paid
});

/** Taking a refund back from the coach's share (commission is not returned: client rule). */
export const REVERSAL_STATUS = Object.freeze({
  REDUCED: 'reduced', // the coach was not paid yet: the share was reduced
  MANUAL: 'manual', // the coach was already paid: recover it from the coach by hand
});

export const CANCELLED_BY = Object.freeze({ CUSTOMER: 'customer', ADMIN: 'admin' });

// ---------------------------------------------------------------------------------------------
// Read schemas (never reject a stored document)
// ---------------------------------------------------------------------------------------------

const toSlots = (v) =>
  (Array.isArray(v) ? v : [])
    .map((s) => ({ day: s?.day ?? null, start: s?.start ?? null }))
    .filter((s) => WEEKDAYS.includes(s.day) && typeof s.start === 'string');

const toPrices = (v) =>
  (Array.isArray(v) ? v : [])
    .map((p) => ({ months: Number(p?.months), price: Number(p?.price) }))
    .filter((p) => PLAN_MONTHS.includes(p.months) && Number.isFinite(p.price))
    .sort((a, b) => a.months - b.months);

const planReadSchema = z.object({
  coachId: fields.string(),
  name: fields.string(),
  description: fields.string(),
  sportId: fields.string(),
  format: fields.lower(),
  mode: fields.lower(),
  venue: fields.map(),
  sessionsPerWeek: fields.number(),
  sessionMinutes: fields.number(),
  schedule: fields.custom(toSlots),
  capacity: fields.number(),
  prices: fields.custom(toPrices),
  active: fields.boolean(),
  createdBy: fields.string(),
  createdAt: fields.date(),
  updatedAt: fields.date(),
});

export const normalizePlan = (data) => planReadSchema.parse(data);

const enrollmentReadSchema = z.object({
  coachId: fields.string(),
  coachName: fields.string(),
  coachPhone: fields.string(),
  planId: fields.string(),
  planName: fields.string(),
  sportId: fields.string(),
  format: fields.lower(),
  mode: fields.lower(),
  venue: fields.map(),
  homeArea: fields.string(),
  homeAddress: fields.string(),
  schedule: fields.custom(toSlots),
  sessionsPerWeek: fields.number(),
  sessionMinutes: fields.number(),
  userUid: fields.string(),
  customerName: fields.string(),
  customerPhone: fields.string(),
  forWhom: fields.lower(),
  studentName: fields.string(),
  studentAge: fields.number(),
  skillLevel: fields.lower(),
  status: fields.lower(),
  startDate: fields.string(),
  endDate: fields.string(),
  monthsPaid: fields.number(),
  holdExpiresAt: fields.date(),
  renewalReminderFor: fields.string(),
  cancelReason: fields.string(),
  cancelledAt: fields.date(),
  cancelledBy: fields.lower(),
  cancelSummary: fields.map(),
  endedAt: fields.date(),
  createdAt: fields.date(),
  updatedAt: fields.date(),
});

export const normalizeEnrollment = (data) => enrollmentReadSchema.parse(data);

const planPaymentReadSchema = z.object({
  enrollmentId: fields.string(),
  coachId: fields.string(),
  planId: fields.string(),
  userUid: fields.string(),
  kind: fields.lower(),
  months: fields.number(),
  planPrice: fields.number(),
  platformFee: fields.number(),
  total: fields.number(),
  amountPaise: fields.number(),
  commissionPerMonth: fields.number(),
  commission: fields.number(),
  coachShare: fields.number(),
  coachSharePaise: fields.number(),
  status: fields.lower(),
  razorpayOrderId: fields.string(),
  razorpayPaymentId: fields.string(),
  paidAt: fields.date(),
  periodStart: fields.string(),
  periodEnd: fields.string(),
  failureReason: fields.string(),
  failedPaymentIds: fields.stringArray(),
  refundStatus: fields.lower(),
  refundId: fields.string(),
  refundAmount: fields.number(),
  refundReason: fields.string(),
  refundError: fields.string(),
  transferStatus: fields.lower(),
  transferAt: fields.date(),
  transferNote: fields.string(),
  reversalStatus: fields.lower(),
  reversalAmount: fields.number(),
  reversalError: fields.string(),
  createdAt: fields.date(),
  updatedAt: fields.date(),
});

export const normalizePlanPayment = (data) => planPaymentReadSchema.parse(data);

const financeReadSchema = z.object({
  commissionPerStudentMonth: fields.number(),
  commissionUpdatedBy: fields.string(),
  commissionUpdatedAt: fields.date(),
  /** % of a paid trial TurfBuddie keeps for this coach (null: the trial settings' default). */
  trialCommissionPercent: fields.number(),
  trialCommissionUpdatedBy: fields.string(),
  trialCommissionUpdatedAt: fields.date(),
  updatedAt: fields.date(),
});

export const normalizeFinance = (data) => financeReadSchema.parse(data);

// ---------------------------------------------------------------------------------------------
// Write schemas (strict)
// ---------------------------------------------------------------------------------------------

const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const slotWrite = z.object({ day: z.enum(WEEKDAYS), start: hhmm }).strict();

export const venueSnapshot = z
  .object({
    key: z.string().min(1),
    type: z.enum(['turf', 'other']),
    turfId: z.string().min(1).nullable(),
    name: z.string().min(1).nullable(),
    address: z.string().nullable(),
    area: z.string().nullable(),
  })
  .strict();

const planFields = {
  coachId: z.string().min(1),
  name: z.string().min(2).max(60),
  description: z.string().max(500),
  sportId: z.string().min(1),
  format: z.enum(PRICE_FORMATS),
  mode: z.enum(TEACHING_MODES),
  venue: venueSnapshot.nullable(),
  sessionsPerWeek: z.number().int().min(1).max(7),
  sessionMinutes: z.number().int().min(30).max(180),
  schedule: z.array(slotWrite).max(7),
  capacity: z.number().int().min(1).max(100),
  prices: z
    .array(
      z
        .object({
          months: z.number().int(),
          price: z.number().int().min(1).max(500_000),
        })
        .strict(),
    )
    .min(1)
    .max(PLAN_MONTHS.length),
  active: z.boolean(),
  createdBy: z.string().min(1).nullable(),
};

export const planWriteSchema = z.object(planFields).strict();
export const planUpdateSchema = z.object(planFields).partial().strict();

const enrollmentFields = {
  coachId: z.string().min(1),
  coachName: z.string().min(1),
  coachPhone: z.string().nullable(),
  planId: z.string().min(1),
  planName: z.string().min(1),
  sportId: z.string().min(1),
  format: z.enum(PRICE_FORMATS),
  mode: z.enum(TEACHING_MODES),
  venue: venueSnapshot.nullable(),
  homeArea: z.string().max(60).nullable(),
  homeAddress: z.string().max(300).nullable(),
  schedule: z.array(slotWrite).min(1).max(7),
  sessionsPerWeek: z.number().int().min(1).max(7),
  sessionMinutes: z.number().int().min(30).max(180),
  userUid: z.string().min(1),
  customerName: z.string().min(1),
  customerPhone: z.string().nullable(),
  forWhom: z.enum(FOR_WHOM),
  studentName: z.string().min(1).max(60),
  studentAge: z.number().int().min(3).max(80),
  skillLevel: z.enum(SKILL_LEVELS),
  status: z.enum(Object.values(ENROLLMENT_STATUS)),
  startDate: isoDate.nullable(),
  endDate: isoDate.nullable(),
  monthsPaid: z.number().int().min(0),
  holdExpiresAt: z.date().nullable(),
  renewalReminderFor: isoDate.nullable(),
  cancelReason: z.string().max(300).nullable(),
  cancelledAt: z.date().nullable(),
  cancelledBy: z.enum(Object.values(CANCELLED_BY)).nullable(),
  cancelSummary: z
    .object({
      attendancePercent: z.number().int().min(0).max(100),
      sessionsHeld: z.number().int().min(0),
      sessionsAttended: z.number().int().min(0),
      refundTotal: z.number().min(0),
    })
    .strict()
    .nullable(),
  endedAt: z.date().nullable(),
};

export const enrollmentWriteSchema = z.object(enrollmentFields).strict();
export const enrollmentUpdateSchema = z.object(enrollmentFields).partial().strict();

const rupees2 = z.number().min(0).multipleOf(0.01);

const planPaymentFields = {
  enrollmentId: z.string().min(1),
  coachId: z.string().min(1),
  planId: z.string().min(1),
  userUid: z.string().min(1),
  kind: z.enum(Object.values(PAYMENT_KIND)),
  months: z.number().int(),
  planPrice: z.number().int().min(1),
  platformFee: rupees2,
  total: rupees2,
  amountPaise: z.number().int().min(100),
  commissionPerMonth: z.number().int().min(0),
  commission: z.number().int().min(0),
  coachShare: z.number().int().min(0),
  coachSharePaise: z.number().int().min(0),
  status: z.enum(Object.values(PLAN_PAYMENT_STATUS)),
  razorpayOrderId: z.string().min(1).nullable(), // set once the checkout is open
  razorpayPaymentId: z.string().min(1).nullable(),
  paidAt: z.date().nullable(),
  periodStart: isoDate.nullable(),
  periodEnd: isoDate.nullable(),
  failureReason: z.string().max(300).nullable(),
  failedPaymentIds: z.array(z.string()).max(20),
  refundStatus: z.enum(Object.values(PLAN_REFUND_STATUS)).nullable(),
  refundId: z.string().min(1).nullable(),
  refundAmount: rupees2.nullable(),
  refundReason: z.string().max(300).nullable(),
  refundError: z.string().max(500).nullable(),
  transferStatus: z.enum(Object.values(TRANSFER_STATUS)),
  transferAt: z.date().nullable(),
  transferNote: z.string().max(300).nullable(),
  reversalStatus: z.enum(Object.values(REVERSAL_STATUS)).nullable(),
  reversalAmount: z.number().int().min(0).nullable(),
  reversalError: z.string().max(500).nullable(),
};

export const planPaymentWriteSchema = z.object(planPaymentFields).strict();
export const planPaymentUpdateSchema = z.object(planPaymentFields).partial().strict();

export const financeWriteSchema = z
  .object({
    commissionPerStudentMonth: z.number().int().min(0).max(100_000).nullable(),
    commissionUpdatedBy: z.string().min(1).nullable(),
    commissionUpdatedAt: z.date().nullable(),
    trialCommissionPercent: z.number().int().min(0).max(100).nullable(),
    trialCommissionUpdatedBy: z.string().min(1).nullable(),
    trialCommissionUpdatedAt: z.date().nullable(),
  })
  .partial()
  .strict();

/** Admin settings for plans (`coachingSettings/plans`); missing fields use these defaults. */
export const PLAN_SETTINGS_DEFAULTS = Object.freeze({
  /** WhatsApp renewal reminder this many days before the plan ends. */
  renewalReminderDays: 3,
  /** Cancelling: % of one month's price refunded when attendance is below the threshold. */
  cancelRefundPercent: 50,
  /** Cancelling: attendance (sessions attended / held in the current period) below this %. */
  cancelAttendanceBelowPercent: 40,
  /** The coach can mark or change attendance up to this many days after a session. */
  attendanceEditDays: 3,
  /** Make-ups can be scheduled up to this many days after the plan's end date. */
  makeupWindowDays: 30,
});

export const planSettingsSchema = z
  .object({
    renewalReminderDays: z.number().int().min(1).max(30),
    cancelRefundPercent: z.number().int().min(0).max(100),
    cancelAttendanceBelowPercent: z.number().int().min(0).max(100),
    attendanceEditDays: z.number().int().min(0).max(30),
    makeupWindowDays: z.number().int().min(0).max(90),
  })
  .strict();
