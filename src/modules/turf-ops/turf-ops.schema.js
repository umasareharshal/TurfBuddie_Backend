import { z } from 'zod';

import { DATE_RE } from '#src/modules/coaching/trial-time.js';

import { BOOKING_SOURCE, LEDGER_PAYMENT } from './turf-ledger.js';

const dateField = z
  .string({ error: 'Date is required (YYYY-MM-DD)' })
  .trim()
  .regex(DATE_RE, 'Date must be YYYY-MM-DD');
const id = (label) =>
  z
    .string({ error: `${label} is required` })
    .trim()
    .min(1)
    .max(128);
const timeSlots = z
  .array(z.string().trim().min(1).max(40), {
    error: 'timeSlots must be a list like ["9 AM - 10 AM"]',
  })
  .min(1, 'Choose at least one slot')
  .max(24);
const optionalText = (max) =>
  z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
    z.string().trim().max(max).optional(),
  );

export const PAYMENT_METHODS = Object.freeze(['cash', 'upi', 'card', 'online_transfer', 'other']);

export const turfParams = z.object({ turfId: id('turfId') });

export const scheduleQuery = z.object({ date: dateField });

export const disableBody = z.object({
  date: dateField,
  timeSlots,
  reason: optionalText(200),
});

export const enableBody = z.object({ date: dateField, timeSlots });

const registered = z.object({ type: z.literal('registered'), userUid: id('userUid') });
const guest = z.object({
  type: z.literal('guest'),
  name: z.string({ error: 'Customer name is required' }).trim().min(1).max(80),
  phone: z.string({ error: 'Phone is required' }).trim().min(10).max(16),
  email: z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
    z.email('Enter a valid email').max(120).optional(),
  ),
});

export const offlineBookingBody = z
  .object({
    date: dateField,
    timeSlots,
    customer: z.discriminatedUnion('type', [registered, guest], {
      error: 'customer.type must be "registered" or "guest"',
    }),
    payment: z.object({
      status: z.enum(['paid', 'pay_at_venue'], {
        error: 'payment.status must be "paid" or "pay_at_venue"',
      }),
      method: z.enum(PAYMENT_METHODS).optional(),
      // Total for all slots; defaults to the turf's hourly price x slots.
      amount: z.coerce.number().min(0).max(1_000_000).optional(),
    }),
    notes: optionalText(500),
  })
  .transform((b) =>
    b.payment.status === 'paid' && !b.payment.method
      ? { ...b, payment: { ...b.payment, method: 'cash' } }
      : b,
  );

const ledgerFields = {
  from: dateField.optional(),
  to: dateField.optional(),
  turfId: id('turfId').optional(),
  source: z.enum(Object.values(BOOKING_SOURCE)).optional(),
  paymentStatus: z.enum(Object.values(LEDGER_PAYMENT)).optional(),
  status: z.enum(['confirmed', 'booked_offline', 'completed', 'cancelled']).optional(),
  limit: z.coerce.number().int().min(1).max(1000).default(200),
  offset: z.coerce.number().int().min(0).default(0),
};
const rangeOk = (q) => !q.from || !q.to || q.from <= q.to;

export const partnerLedgerQuery = z
  .object(ledgerFields)
  .refine(rangeOk, 'from must be on or before to');

export const adminLedgerQuery = z
  .object({ ...ledgerFields, ownerId: id('ownerId').optional() })
  .refine(rangeOk, 'from must be on or before to');

export const lookupQuery = z.object({
  phone: z.string({ error: 'phone is required' }).trim().min(10).max(16),
});
