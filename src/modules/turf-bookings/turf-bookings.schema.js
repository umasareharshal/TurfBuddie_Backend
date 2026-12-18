import { z } from 'zod';

import { DATE_RE, TIME_RE } from '#src/modules/coaching/trial-time.js';

import { TURF_BOOKING_STATUS, WEEKDAYS } from './turf-booking.model.js';

const dateField = z
  .string({ error: 'Date is required (YYYY-MM-DD)' })
  .trim()
  .regex(DATE_RE, 'Date must be YYYY-MM-DD');
const timeField = z
  .string({ error: 'Time is required (HH:mm)' })
  .trim()
  .regex(TIME_RE, 'Time must be HH:mm (24-hour, India time)');
const id = (label) =>
  z
    .string({ error: `${label} is required` })
    .trim()
    .min(1)
    .max(128);
const names = (label) =>
  z
    .array(z.string().trim().min(1).max(60), { error: `${label} must be a list of names` })
    .max(20)
    .transform((list) => [...new Set(list)]);

const slotFields = {
  court: z.string({ error: 'court is required' }).trim().min(1).max(60),
  sports: names('sports'),
  formats: names('formats'),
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
    .refine((m) => m % 15 === 0, 'Slot length must be in steps of 15 minutes')
    .pipe(z.number().min(30, 'Slot length must be at least 30 minutes').max(600)),
  capacity: z.coerce
    .number()
    .int('Capacity must be a whole number')
    .min(1, 'Capacity must be at least 1')
    .max(50, 'Capacity must be at most 50'),
  price: z.coerce
    .number()
    .int('Price must be a whole number of rupees')
    .min(0, 'Price must be 0 (free) or more')
    .max(100_000, 'Price must be at most ₹1,00,000'),
  validFrom: dateField.nullable(),
  validUntil: dateField.nullable(),
  note: z.string().trim().max(300, 'Note must be at most 300 characters').nullable(),
};

/** POST .../slots. Defaults: 60 minutes, capacity 1, free, any sport and format, no dates. */
export const createSlotBody = z
  .object({
    ...slotFields,
    sports: slotFields.sports.default([]),
    formats: slotFields.formats.default([]),
    durationMinutes: slotFields.durationMinutes.default(60),
    capacity: slotFields.capacity.default(1),
    price: slotFields.price.default(0),
    validFrom: slotFields.validFrom.default(null),
    validUntil: slotFields.validUntil.default(null),
    note: slotFields.note.default(null),
  })
  .strict();

/** PATCH .../slots/:slotId: any field; `active: false` retires the slot, `true` brings it back. */
export const updateSlotBody = z
  .object({ ...slotFields, active: z.boolean() })
  .partial()
  .strict()
  .refine((patch) => Object.keys(patch).length > 0, 'Send at least one field to change');

export const cancelDateBody = z
  .object({
    date: dateField,
    reason: z
      .string({ error: 'Reason is required' })
      .trim()
      .min(3, 'Reason must be at least 3 characters')
      .max(300, 'Reason must be at most 300 characters'),
  })
  .strict();

export const reasonBody = z
  .object({
    reason: z
      .string({ error: 'Reason is required' })
      .trim()
      .min(3, 'Reason must be at least 3 characters')
      .max(300, 'Reason must be at most 300 characters'),
  })
  .strict();

export const outcomeBody = z
  .object({
    outcome: z.enum([TURF_BOOKING_STATUS.COMPLETED, TURF_BOOKING_STATUS.NO_SHOW], {
      error: 'outcome must be completed or no_show',
    }),
  })
  .strict();

export const bookBody = z
  .object({
    slotId: id('slotId'),
    date: dateField,
    sport: z.string().trim().min(1).max(60).optional(),
    format: z.string().trim().min(1).max(60).optional(),
    /** Same key again (double tap, retry) returns the same booking. Also: Idempotency-Key header. */
    idempotencyKey: z.string().trim().min(8).max(100).optional(),
  })
  .strict();

export const availabilityQuery = z.object({
  date: dateField,
  sport: z.string().trim().min(1).max(60).optional(),
});

export const partnerBookingsQuery = z
  .object({
    date: dateField.optional(),
    from: dateField.optional(),
    to: dateField.optional(),
    status: z.enum(Object.values(TURF_BOOKING_STATUS)).optional(),
  })
  .refine((q) => !(q.date && (q.from || q.to)), 'Send either date, or from / to')
  .refine((q) => !q.from || !q.to || q.from <= q.to, 'from must be on or before to');

export const turfIdParams = z.object({ turfId: id('turfId') });
export const slotParams = z.object({ turfId: id('turfId'), slotId: id('slotId') });
export const slotDateParams = slotParams.extend({ date: dateField });
export const bookingIdParams = z.object({ bookingId: id('bookingId') });
