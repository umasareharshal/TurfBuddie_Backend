import { z } from 'zod';

import { PRICE_FORMATS, TEACHING_MODES, WEEKDAYS, cleanName } from './coaching.model.js';
import {
  ENROLLMENT_STATUS,
  PLAN_MONTHS,
  PLAN_PAYMENT_STATUS,
  TRANSFER_STATUS,
  planSettingsSchema,
} from './plan.model.js';
import { FOR_WHOM, SKILL_LEVELS } from './trial.model.js';
import { TIME_RE } from './trial-time.js';

const blank = (v) => (v === '' ? undefined : v);

const slot = z
  .object({
    day: z.enum(WEEKDAYS, { error: `day must be one of: ${WEEKDAYS.join(', ')}` }),
    start: z.string().trim().regex(TIME_RE, 'start must be HH:mm (24-hour, India time)'),
  })
  .strict();

const months = z.coerce
  .number({ error: 'months is required' })
  .int()
  .refine((m) => PLAN_MONTHS.includes(m), `months must be one of ${PLAN_MONTHS.join(', ')}`);

const planShape = {
  name: z
    .string({ error: 'Plan name is required' })
    .trim()
    .min(2, 'Plan name must be at least 2 characters')
    .max(60, 'Plan name must be at most 60 characters'),
  description: z.string().trim().max(500, 'Description must be at most 500 characters').optional(),
  sportId: z.string({ error: 'sportId is required' }).trim().min(1).max(60),
  format: z.enum(PRICE_FORMATS, { error: 'format must be group or one_to_one' }),
  mode: z.enum(TEACHING_MODES, { error: 'mode must be venue or home' }),
  venueKey: z.string().trim().min(1).max(200).optional(),
  sessionsPerWeek: z.coerce
    .number()
    .int()
    .min(1, 'At least 1 session a week')
    .max(7, 'At most 7 sessions a week'),
  sessionMinutes: z.coerce
    .number()
    .int()
    .min(30, 'Sessions are at least 30 minutes')
    .max(180, 'Sessions are at most 180 minutes')
    .refine((m) => m % 15 === 0, 'Session length must be in steps of 15 minutes'),
  schedule: z.array(slot).max(7).optional(),
  capacity: z.coerce
    .number()
    .int()
    .min(1, 'Capacity must be at least 1')
    .max(100, 'Capacity must be at most 100')
    .optional(),
  prices: z
    .array(
      z
        .object({
          months,
          price: z.coerce
            .number()
            .int('Price must be whole rupees')
            .min(1, 'Price must be at least ₹1')
            .max(500_000),
        })
        .strict(),
    )
    .min(1, 'Add at least one price')
    .max(PLAN_MONTHS.length),
  active: z.boolean().optional(),
};

/** POST /api/coaches/me/plans, POST /api/admin/coaches/:coachId/plans */
export const createPlanBody = z.object(planShape).strict();

/** PATCH .../plans/:planId: any plan field. */
export const updatePlanBody = z
  .object(planShape)
  .partial()
  .strict()
  .refine((b) => Object.keys(b).length > 0, 'Send at least one field to change');

export const planIdParams = z.object({ planId: z.string().trim().min(1).max(128) });
export const coachPlanParams = z.object({
  coachId: z.string().trim().min(1).max(128),
  planId: z.string().trim().min(1).max(128),
});
export const coachIdOnlyParams = z.object({ coachId: z.string().trim().min(1).max(128) });
export const adminPlanParams = coachPlanParams;

const optionalText = (min, max, label) =>
  z
    .string()
    .trim()
    .min(min, `${label} must be at least ${min} characters`)
    .max(max, `${label} must be at most ${max} characters`)
    .optional();

/** POST /api/coaches/:coachId/plans/:planId/enroll */
export const enrollBody = z
  .object({
    months,
    forWhom: z.enum(FOR_WHOM, { error: 'forWhom must be self or child' }),
    studentName: z
      .string({ error: 'Student name is required' })
      .trim()
      .min(2, 'Student name must be at least 2 characters')
      .max(60)
      .transform(cleanName),
    studentAge: z.coerce
      .number({ error: 'Student age is required' })
      .int('Age must be a whole number')
      .min(3, 'Age must be at least 3')
      .max(80, 'Age must be at most 80'),
    skillLevel: z.enum(SKILL_LEVELS, {
      error: 'Skill level must be beginner, intermediate or advanced',
    }),
    slots: z.array(slot).max(7).optional(),
    homeArea: optionalText(2, 60, 'Home area').transform((v) => (v ? cleanName(v) : v)),
    homeAddress: optionalText(10, 300, 'Home address'),
  })
  .strict();

export const renewBody = z.object({ months }).strict();

export const enrollmentIdParams = z.object({ enrollmentId: z.string().trim().min(1).max(128) });
export const planPaymentIdParams = z.object({ planPaymentId: z.string().trim().min(1).max(128) });

export const studentsQuery = z.object({
  status: z.preprocess(blank, z.enum(['active', 'ended']).optional()),
});

export const commissionBody = z
  .object({
    commissionPerStudentMonth: z.coerce
      .number({ error: 'commissionPerStudentMonth is required (₹ per student per month)' })
      .int('Commission must be whole rupees')
      .min(0)
      .max(100_000),
  })
  .strict();

export const adminEnrollmentsQuery = z.object({
  coachId: z.preprocess(blank, z.string().trim().max(128).optional()),
  status: z.preprocess(blank, z.enum(Object.values(ENROLLMENT_STATUS)).optional()),
});

export const adminPaymentsQuery = z.object({
  coachId: z.preprocess(blank, z.string().trim().max(128).optional()),
  status: z.preprocess(blank, z.enum(Object.values(PLAN_PAYMENT_STATUS)).optional()),
  transfer: z.preprocess(blank, z.enum(Object.values(TRANSFER_STATUS)).optional()),
});

export const offlinePayoutBody = z
  .object({ note: z.string({ error: 'Add a note (e.g. UPI reference)' }).trim().min(3).max(200) })
  .strict();

export const planSettingsBody = planSettingsSchema
  .partial()
  .refine((b) => Object.keys(b).length > 0, 'Send at least one setting to change');

// ---------------------------------------------------------------------------------------------
// Chunk 3b: sessions, attendance, leave, make-ups, cancelling
// ---------------------------------------------------------------------------------------------

const isoDate = (label) =>
  z
    .string({ error: `${label} is required (YYYY-MM-DD)` })
    .trim()
    .regex(/^\d{4}-\d{2}-\d{2}$/, `${label} must be YYYY-MM-DD`);

export const sessionsQuery = z.object({
  from: z.preprocess(blank, isoDate('from').optional()),
  to: z.preprocess(blank, isoDate('to').optional()),
});

export const sessionIdParams = z.object({ sessionId: z.string().trim().min(3).max(200) });

export const attendanceBody = z
  .object({
    attendance: z
      .array(
        z
          .object({
            enrollmentId: z.string().trim().min(1).max(128),
            status: z.enum(['present', 'absent'], { error: 'status must be present or absent' }),
          })
          .strict(),
      )
      .min(1, 'Mark at least one student')
      .max(100),
  })
  .strict();

const reason = z.string().trim().max(300, 'Reason must be at most 300 characters').optional();

export const missedBody = z.object({ reason }).strict();

export const leaveBody = z.object({ from: isoDate('from'), to: isoDate('to'), reason }).strict();

export const makeupBody = z
  .object({
    makeupFor: z
      .string({ error: 'makeupFor (the missed session id) is required' })
      .trim()
      .min(3)
      .max(200),
    date: isoDate('date'),
    start: z.string().trim().regex(TIME_RE, 'start must be HH:mm (24-hour, India time)'),
  })
  .strict();

export const adminCancelBody = z
  .object({
    reason: z.string({ error: 'Add a reason' }).trim().min(3).max(300),
    refundAmount: z.coerce.number().int('Refund must be whole rupees').min(0).optional(),
  })
  .strict();

export const retryRefundBody = z.object({ offline: z.boolean().default(false) }).strict();
