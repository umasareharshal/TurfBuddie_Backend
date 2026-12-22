/**
 * Coaching trials: `coachTrials/{trialId}`, one document per trial booking.
 *
 * Trials are booked on the coach's trial slots (coaches/{id}.trialSlots, trial-slots.js): a slot
 * on a date is an "occurrence" that takes up to `capacity` customers. A booking copies what it
 * needs from the slot (time, length, price, venue), so later slot edits never change it.
 *
 * Lifecycle (a free trial is confirmed at once, a paid one when the payment arrives):
 *
 *   awaiting_payment --paid--> confirmed --coach proposes--> proposed --customer accepts--> confirmed (new time)
 *        |                       |   \                            \--customer declines--> cancelled (refunded in full)
 *        |                       |    \--customer cancels (before cut-off)--> cancelled (refund % from settings)
 *        |                       \--after the start: coach marks--> completed | no_show
 *        |                            (not marked: the coach is reminded `outcomeReminderMinutesAfter`
 *        |                             the end, then it is marked completed `autoCompleteHours` after)
 *        |--hold expired--> expired
 *        |--checkout closed / cancelled before paying--> cancelled
 *        \--paid but can no longer happen (time taken, cancelled...)--> cancelled, refund pending
 *   confirmed / awaiting_payment --the coach cancels the slot date--> cancelled (paid: refunded)
 *   confirmed / proposed --the coach cancels the trial--> cancelled (paid: refunded in full)
 *   proposed --customer declines, or doesn't answer by the proposed time--> cancelled, refunded in full
 *
 * A completed trial is a lead for the coach: the customer app shows the coach's plans
 * (`showCoachPlans`), and with COACHING_PLAN_PURCHASE=coach the coach sells the plan offline.
 *   free trials start at confirmed.
 *
 * Times that block the coach: confirmed trials, proposed trials (at the proposed time; their
 * place on the old slot occurrence is released at once), and awaiting_payment trials until
 * their hold expires.
 *
 * A paid trial's payment is `payments/{trialId}` (payments platform, purpose coaching_trial);
 * `orderId` / `paymentId` are the gateway's order and payment ids. Trials paid before the
 * platform have no `payments` document and are refunded through the old path.
 */
import { z } from 'zod';

import { fields } from '#src/core/db/fields.js';

import { SKILL_LEVELS } from './coaching.model.js';

export { SKILL_LEVELS };

export const TRIAL_STATUS = Object.freeze({
  AWAITING_PAYMENT: 'awaiting_payment',
  CONFIRMED: 'confirmed',
  PROPOSED: 'proposed',
  CANCELLED: 'cancelled',
  EXPIRED: 'expired',
  COMPLETED: 'completed',
  NO_SHOW: 'no_show',
});

/** Statuses that hold a coach's time and count towards "one trial per customer per coach". */
export const ACTIVE_TRIAL_STATUSES = Object.freeze([
  TRIAL_STATUS.AWAITING_PAYMENT,
  TRIAL_STATUS.CONFIRMED,
  TRIAL_STATUS.PROPOSED,
]);

/** Done trials also count towards the limit (one trial per customer per coach). */
export const COUNTED_TRIAL_STATUSES = Object.freeze([
  ...ACTIVE_TRIAL_STATUSES,
  TRIAL_STATUS.COMPLETED,
  TRIAL_STATUS.NO_SHOW,
]);

export const REFUND_STATUS = Object.freeze({
  NONE: 'none',
  DUE: 'due', // an admin issues it (coach could not do the trial and the customer cancelled)
  PENDING: 'pending', // requested; the refund engine is sending it (retried until accepted)
  REFUNDED: 'refunded',
  FAILED: 'failed', // automatic refund failed: an admin retries it
});

export const CANCELLED_BY = Object.freeze({
  CUSTOMER: 'customer',
  COACH: 'coach',
  ADMIN: 'admin',
});

export const FOR_WHOM = Object.freeze(['self', 'child']);

const trialReadSchema = z.object({
  coachId: fields.string(),
  slotId: fields.string(),
  sportId: fields.string(),
  coachName: fields.string(),
  coachPhone: fields.string(),
  userUid: fields.string(),
  customerName: fields.string(),
  customerPhone: fields.string(),
  forWhom: fields.lower(),
  studentName: fields.string(),
  studentAge: fields.number(),
  skillLevel: fields.lower(),
  mode: fields.lower(),
  venue: fields.map(),
  homeAddress: fields.string(),
  homeArea: fields.string(),
  start: fields.date(),
  durationMinutes: fields.number(),
  status: fields.lower(),
  proposedStart: fields.date(),
  proposalReason: fields.string(),
  price: fields.number(),
  orderId: fields.string(),
  paymentId: fields.string(),
  paidAt: fields.date(),
  holdExpiresAt: fields.date(),
  refundStatus: fields.lower(),
  refundAmount: fields.number(),
  refundId: fields.string(),
  refundedAt: fields.date(),
  refundedBy: fields.string(),
  cancelledBy: fields.lower(),
  cancelReason: fields.string(),
  cancelledAt: fields.date(),
  completedAt: fields.date(),
  completedBy: fields.lower(),
  reminderSentAt: fields.date(),
  outcomeReminderSentAt: fields.date(),
  commissionPercent: fields.number(),
  commission: fields.number(),
  coachShare: fields.number(),
  createdAt: fields.date(),
  updatedAt: fields.date(),
});

export const normalizeTrial = (data) => trialReadSchema.parse(data);

const venueWrite = z
  .object({
    key: z.string().min(1),
    type: z.enum(['turf', 'other']),
    turfId: z.string().min(1).nullable(),
    name: z.string().min(1).nullable(),
    address: z.string().nullable(),
    area: z.string().nullable(),
  })
  .strict();

const trialFields = {
  coachId: z.string().min(1),
  /** The coach's trial slot it was booked on (null: a time the coach proposed instead). */
  slotId: z.string().min(1).nullable(),
  sportId: z.string().min(1).nullable(),
  coachName: z.string().min(1),
  coachPhone: z.string().nullable(),
  userUid: z.string().min(1),
  customerName: z.string().min(1),
  customerPhone: z.string().nullable(),
  forWhom: z.enum(FOR_WHOM),
  studentName: z.string().min(1).max(60),
  studentAge: z.number().int().min(3).max(80),
  skillLevel: z.enum(SKILL_LEVELS),
  mode: z.enum(['venue', 'home']),
  venue: venueWrite.nullable(),
  homeAddress: z.string().max(300).nullable(),
  homeArea: z.string().max(60).nullable(),
  start: z.date(),
  durationMinutes: z.number().int().min(15).max(240),
  status: z.enum(Object.values(TRIAL_STATUS)),
  proposedStart: z.date().nullable(),
  proposalReason: z.string().max(300).nullable(),
  price: z.number().int().min(0),
  orderId: z.string().min(1).nullable(),
  paymentId: z.string().min(1).nullable(),
  paidAt: z.date().nullable(),
  holdExpiresAt: z.date().nullable(),
  refundStatus: z.enum(Object.values(REFUND_STATUS)),
  refundAmount: z.number().int().min(0).nullable(),
  refundId: z.string().min(1).nullable(),
  refundedAt: z.date().nullable(),
  refundedBy: z.string().min(1).nullable(),
  cancelledBy: z.enum(Object.values(CANCELLED_BY)).nullable(),
  cancelReason: z.string().max(300).nullable(),
  cancelledAt: z.date().nullable(),
  completedAt: z.date().nullable(),
  /** Who marked the outcome: the coach, or the system when the coach never did. */
  completedBy: z.enum(['coach', 'system']).nullable().optional(),
  reminderSentAt: z.date().nullable(),
  /** When the coach was reminded to mark the trial completed or no-show. */
  outcomeReminderSentAt: z.date().nullable().optional(),
  /**
   * Money split of a paid trial, fixed at booking (₹): TurfBuddie keeps `commission`
   * (`commissionPercent` of the price), the coach is owed `coachShare`. Free trials: null / 0 / 0.
   * A refund reverses both in proportion (trial-ledger.js).
   */
  commissionPercent: z.number().int().min(0).max(100).nullable().optional(),
  commission: z.number().int().min(0).optional(),
  coachShare: z.number().int().min(0).optional(),
};

export const trialWriteSchema = z.object(trialFields).strict();
export const trialUpdateSchema = z.object(trialFields).partial().strict();

/** Admin settings for trials (`coachingSettings/trials`); missing fields use these defaults. */
export const TRIAL_SETTINGS_DEFAULTS = Object.freeze({
  /** Customers may cancel or reschedule until this many hours before the start. */
  cancelCutoffHours: 4,
  /** % of a paid trial refunded when the customer cancels before the cut-off. */
  customerCancelRefundPercent: 100,
  /** WhatsApp reminder to customer and coach this many minutes before the start. */
  reminderMinutesBefore: 120,
  /** How many days ahead trials can be booked. */
  bookingWindowDays: 14,
  /** Earliest start: this many minutes from now. */
  minLeadMinutes: 120,
  /** Offered start times step, from the start of each weekly window. */
  slotStepMinutes: 30,
  /** Remind the coach to mark completed / no-show this many minutes after the trial ends. */
  outcomeReminderMinutesAfter: 60,
  /** Not marked this many hours after the end: marked completed by the system (0 = never). */
  autoCompleteHours: 24,
  /**
   * % of a paid trial TurfBuddie keeps (the rest is owed to the coach), for coaches without
   * their own % (coachFinances/{coachId}.trialCommissionPercent). Saved on each trial at booking.
   */
  trialCommissionPercent: 0,
});

export const trialSettingsSchema = z
  .object({
    cancelCutoffHours: z.number().int().min(0).max(72),
    customerCancelRefundPercent: z.number().int().min(0).max(100),
    reminderMinutesBefore: z
      .number()
      .int()
      .min(15)
      .max(24 * 60),
    bookingWindowDays: z.number().int().min(1).max(60),
    minLeadMinutes: z
      .number()
      .int()
      .min(0)
      .max(7 * 24 * 60),
    slotStepMinutes: z
      .number()
      .int()
      .refine((m) => [15, 30, 60].includes(m), 'Use 15, 30 or 60'),
    outcomeReminderMinutesAfter: z
      .number()
      .int()
      .min(0)
      .max(24 * 60),
    autoCompleteHours: z
      .number()
      .int()
      .min(0)
      .max(7 * 24),
    trialCommissionPercent: z.number().int().min(0).max(100),
  })
  .strict();
