import { z } from 'zod';

import { AGE_GROUPS, TEACHING_MODES, WEEKDAYS, cleanName } from './coaching.model.js';
import {
  FOR_WHOM,
  REFUND_STATUS,
  SKILL_LEVELS,
  TRIAL_STATUS,
  trialSettingsSchema,
} from './trial.model.js';
import { DATE_RE, TIME_RE, fromIst } from './trial-time.js';

const dateField = z
  .string({ error: 'Date is required (YYYY-MM-DD)' })
  .trim()
  .regex(DATE_RE, 'Date must be YYYY-MM-DD');
const timeField = z
  .string({ error: 'Time is required (HH:mm)' })
  .trim()
  .regex(TIME_RE, 'Time must be HH:mm (24-hour, India time)');

const optionalText = (min, max, label) =>
  z
    .string()
    .trim()
    .min(min, `${label} must be at least ${min} characters`)
    .max(max, `${label} must be at most ${max} characters`)
    .optional();

const slotIdField = z.string({ error: 'slotId is required' }).trim().min(1).max(40);

// The app sends the student nested: { student: { forWhom, name, age, skillLevel } }.
// Flatten it to the field names below. A flat field that is also sent wins.
const STUDENT_KEYS = { name: 'studentName', age: 'studentAge' };
const flattenStudent = (body) => {
  const { student, ...rest } = body ?? {};
  if (!student || typeof student !== 'object' || Array.isArray(student)) return body;
  const flat = {};
  for (const [key, value] of Object.entries(student)) flat[STUDENT_KEYS[key] ?? key] = value;
  return { ...flat, ...rest };
};

/**
 * POST /api/coaches/:coachId/trials: one of the coach's trial slots on a date.
 * Student details may be flat or nested under `student` (see flattenStudent).
 */
const trialRequestFields = z
  .object({
    slotId: slotIdField,
    date: dateField,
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
    // @Home slots only: where the coach comes to.
    homeArea: optionalText(2, 60, 'Home area').transform((v) => (v ? cleanName(v) : v)),
    homeAddress: optionalText(10, 300, 'Home address'),
  })
  .strict();

export const requestTrialBody = z.preprocess(flattenStudent, trialRequestFields);

/** Move a booked trial to another slot occurrence (same price and mode). */
export const rescheduleBody = z.object({ slotId: slotIdField, date: dateField }).strict();

export const proposeBody = z
  .object({
    date: dateField,
    time: timeField,
    reason: z.string().trim().max(300, 'Reason must be at most 300 characters').optional(),
  })
  .strict();

/**
 * POST /api/coaching/trials/:trialId/accept-proposal { proposedStart? }: the proposal's
 * `start.at` the customer saw (ISO); when the coach changed it meanwhile the API answers 409.
 */
export const acceptProposalBody = z.preprocess(
  (v) => v ?? {},
  z
    .object({
      proposedStart: z.preprocess(
        (v) => (v === '' || v === null ? undefined : v),
        z.iso
          .datetime({ offset: true, error: 'proposedStart must be an ISO date-time' })
          .transform((v) => new Date(v))
          .optional(),
      ),
    })
    .strict(),
);

export const trialIdParams = z.object({ trialId: z.string().trim().min(1).max(128) });
export const coachTrialParams = z.object({ coachId: z.string().trim().min(1).max(128) });
export const slotIdParams = z.object({ slotId: slotIdField });
export const coachSlotParams = coachTrialParams.extend({ slotId: slotIdField });

/** GET /api/coaches/:coachId/trial-times?sportId=&mode= */
export const trialTimesQuery = z.object({
  sportId: z.preprocess((v) => (v === '' ? undefined : v), z.string().trim().max(60).optional()),
  mode: z.preprocess((v) => (v === '' ? undefined : v), z.enum(TEACHING_MODES).optional()),
});

// ---------------------------------------------------------------------------------------------
// Trial slots (the coach, or an admin for a coach)
// ---------------------------------------------------------------------------------------------

const slotFields = {
  /** Weekdays, or "daily" for every day. */
  days: z.union(
    [
      z.literal('daily').transform(() => [...WEEKDAYS]),
      z
        .array(z.enum(WEEKDAYS, { error: `days must be from: ${WEEKDAYS.join(', ')}` }))
        .min(1, 'Pick at least one day')
        .max(7)
        .transform((days) => WEEKDAYS.filter((d) => days.includes(d))),
    ],
    { error: `days must be "daily" or a list of: ${WEEKDAYS.join(', ')}` },
  ),
  start: timeField,
  durationMinutes: z.coerce
    .number()
    .int()
    .refine((m) => m % 15 === 0, 'Trial length must be in steps of 15 minutes')
    .pipe(z.number().min(15).max(240, 'Trial length must be at most 4 hours')),
  mode: z.enum(TEACHING_MODES, { error: 'mode must be venue or home' }),
  venueKey: z.string().trim().min(1).max(200).nullable(),
  sportId: z.string({ error: 'sportId is required' }).trim().min(1).max(60),
  capacity: z.coerce
    .number()
    .int('Capacity must be a whole number')
    .min(1, 'Capacity must be at least 1')
    .max(100, 'Capacity must be at most 100'),
  price: z.coerce
    .number()
    .int('Price must be a whole number of rupees')
    .min(0, 'Price must be 0 (free) or more')
    .max(100_000, 'Price must be at most ₹1,00,000'),
  ageGroups: z
    .array(z.enum(AGE_GROUPS, { error: `ageGroups must be from: ${AGE_GROUPS.join(', ')}` }))
    .min(1, 'Pick at least one age group')
    .transform((groups) => AGE_GROUPS.filter((g) => groups.includes(g))),
  skillLevels: z
    .array(z.enum(SKILL_LEVELS, { error: `skillLevels must be from: ${SKILL_LEVELS.join(', ')}` }))
    .transform((levels) => SKILL_LEVELS.filter((l) => levels.includes(l))),
  validFrom: dateField.nullable(),
  validUntil: dateField.nullable(),
  note: z.string().trim().max(300, 'Note must be at most 300 characters').nullable(),
};

/**
 * POST .../trial-slots. Defaults: 60 minutes, capacity 1, free, every age group on the coach's
 * profile, any skill level, no date range, no note. Venue slots need venueKey.
 */
export const trialSlotBody = z
  .object({
    ...slotFields,
    durationMinutes: slotFields.durationMinutes.default(60),
    venueKey: slotFields.venueKey.optional(),
    capacity: slotFields.capacity.default(1),
    price: slotFields.price.default(0),
    ageGroups: slotFields.ageGroups.optional(),
    skillLevels: slotFields.skillLevels.default([]),
    validFrom: slotFields.validFrom.default(null),
    validUntil: slotFields.validUntil.default(null),
    note: slotFields.note.default(null),
  })
  .strict();

/** PATCH .../trial-slots/:slotId: any of the fields; `active: true` brings a retired slot back. */
export const trialSlotPatchBody = z
  .object({ ...slotFields, active: z.boolean() })
  .partial()
  .strict()
  .refine((b) => Object.keys(b).length > 0, 'Send at least one field to change');

/** POST .../trial-slots/:slotId/cancel-date: no trial that day; bookings are cancelled. */
export const cancelSlotDateBody = z
  .object({
    date: dateField,
    reason: z
      .string({ error: 'Reason is required' })
      .trim()
      .min(3, 'Reason must be at least 3 characters')
      .max(300, 'Reason must be at most 300 characters'),
  })
  .strict();

export const coachTrialsQuery = z.object({
  period: z.preprocess((v) => (v === '' ? undefined : v), z.enum(['upcoming', 'past']).optional()),
});

const blank = (v) => (v === '' ? undefined : v);

export const adminTrialsQuery = z.object({
  status: z.preprocess(blank, z.enum(Object.values(TRIAL_STATUS)).optional()),
  coachId: z.preprocess(blank, z.string().trim().max(128).optional()),
  refund: z.preprocess(blank, z.enum(Object.values(REFUND_STATUS)).optional()),
});

/**
 * Trial ledger period, India dates on the booking time: from (inclusive) to (inclusive).
 * Parsed into `{ from: Date, to: Date }` with `to` = the start of the day after.
 */
export const trialLedgerQuery = z
  .object({
    from: z.preprocess(blank, dateField.optional()),
    to: z.preprocess(blank, dateField.optional()),
  })
  .refine((q) => !q.from || !q.to || q.from <= q.to, 'from must be on or before to')
  .transform((q) => {
    const end = q.to ? fromIst(q.to, '00:00') : null;
    return {
      from: q.from ? (fromIst(q.from, '00:00') ?? undefined) : undefined,
      to: end ? new Date(end.getTime() + 24 * 60 * 60 * 1000) : undefined,
    };
  });

/** Admin: a coach's trial commission % (null = use the trial settings' default). */
export const trialCommissionBody = z
  .object({
    trialCommissionPercent: z
      .number({ error: 'trialCommissionPercent is required (0-100, or null for the default)' })
      .int('Use a whole percent')
      .min(0, 'Use 0-100')
      .max(100, 'Use 0-100')
      .nullable(),
  })
  .strict();

export const adminRefundBody = z.object({ offline: z.boolean().default(false) }).strict();

export const trialSettingsBody = trialSettingsSchema
  .partial()
  .refine((b) => Object.keys(b).length > 0, 'Send at least one setting to change');

/** Weekly working hours (one-to-one plan classes are picked inside them). */
export const availabilityBody = z
  .object({
    availability: z
      .array(
        z
          .object({
            day: z.enum(WEEKDAYS, { error: `day must be one of: ${WEEKDAYS.join(', ')}` }),
            start: timeField,
            end: timeField,
          })
          .strict(),
      )
      .max(28, 'At most 28 weekly windows'),
  })
  .strict();

/**
 * GET /api/coaches/me/ledger (and the admin view): trials + plan payments grouped by India day
 * or month. from / to: India dates (inclusive) on the booking / payment time; default this
 * month (day view) or the last 12 months (month view). Paginated by period: `limit` periods
 * from `cursor` (an offset, like GET /api/coaches).
 */
export const coachLedgerQuery = z
  .object({
    groupBy: z.preprocess(blank, z.enum(['day', 'month']).default('day')),
    type: z.preprocess(blank, z.enum(['all', 'trial', 'plan']).default('all')),
    from: z.preprocess(blank, dateField.optional()),
    to: z.preprocess(blank, dateField.optional()),
    limit: z.preprocess(blank, z.coerce.number().int().min(1).max(100).default(31)),
    cursor: z.preprocess(blank, z.coerce.number().int().min(0).max(100_000).default(0)),
    entries: z.preprocess(blank, z.stringbool().default(true)),
  })
  .refine((q) => !q.from || !q.to || q.from <= q.to, 'from must be on or before to');
