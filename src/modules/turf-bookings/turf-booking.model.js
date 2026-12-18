/**
 * Turf slot bookings (Partner App): `turfBookings/{bookingId}`, one document per booking of one
 * slot on one date. The turf owner publishes slots (`Turfs/{turfId}.bookingSlots`, see
 * turf-slots.js); the customer books a slot on a date. A booking copies what it needs from the
 * slot (court, time, length, price), so later slot edits never change it.
 *
 * Lifecycle (a free slot is confirmed at once, a paid one when Razorpay's payment arrives):
 *
 *   awaiting_payment --paid--> confirmed --slot started, owner marks--> completed | no_show
 *        |                       |          (not marked: completed `autoCompleteHours` after the end)
 *        |                       |--customer cancels before the cut-off--> cancelled (refund %)
 *        |                       \--owner cancels it / the date--> cancelled (refunded in full)
 *        |--hold expired--> expired
 *        |--checkout closed / cancelled before paying--> cancelled
 *        \--paid but can no longer happen (date cancelled, slot taken...)--> cancelled, refunded
 *
 *   reschedule_proposed is reserved for the owner proposing another time; no endpoint sets it yet.
 *
 * Places on a slot date are taken by confirmed bookings and by awaiting_payment ones until their
 * hold expires (plus older bookings in `Turfs.timeSlots`, see turf-slots.js). Each active booking
 * is also mirrored into `Turfs.timeSlots`, so the cart, WhatsApp bot and v1 API see it as taken.
 *
 * A paid booking's payment is `payments/{bookingId}` (payments platform, purpose turf_booking);
 * `orderId` / `paymentId` are Razorpay's order and payment ids.
 */
import { z } from 'zod';

import { fields } from '#src/core/db/fields.js';

export const TURF_BOOKING_STATUS = Object.freeze({
  AWAITING_PAYMENT: 'awaiting_payment',
  CONFIRMED: 'confirmed',
  RESCHEDULE_PROPOSED: 'reschedule_proposed',
  COMPLETED: 'completed',
  NO_SHOW: 'no_show',
  CANCELLED: 'cancelled',
  EXPIRED: 'expired',
});

export const TURF_REFUND_STATUS = Object.freeze({
  NONE: 'none',
  PENDING: 'pending', // requested; the refund engine is sending it (retried until accepted)
  REFUNDED: 'refunded', // Razorpay accepted it (processed or on its way to the bank)
  DUE: 'due', // owed but cannot be sent automatically (no payment record): an admin settles it
  FAILED: 'failed', // the automatic refund failed: an admin retries it
});

export const TURF_CANCELLED_BY = Object.freeze({
  CUSTOMER: 'customer',
  OWNER: 'owner',
  ADMIN: 'admin',
  SYSTEM: 'system',
});

/** Owner payout of a booking's share. */
export const PAYOUT_STATUS = Object.freeze({
  NONE: 'none', // nothing owed (free, never paid, or refunded in full)
  NOT_PAID: 'not_paid',
  PAID: 'paid',
});

/** Bookings whose slot is (or will be) played: the owner's day sheet. */
export const PLAYED_STATUSES = Object.freeze([
  TURF_BOOKING_STATUS.CONFIRMED,
  TURF_BOOKING_STATUS.RESCHEDULE_PROPOSED,
  TURF_BOOKING_STATUS.COMPLETED,
  TURF_BOOKING_STATUS.NO_SHOW,
]);

export const UNPAID_CANCEL_REASON = 'Cancelled before payment';

const bookingReadSchema = z.object({
  turfId: fields.string(),
  turfName: fields.string(),
  ownerId: fields.string(),
  slotId: fields.string(),
  court: fields.string(),
  sport: fields.string(),
  format: fields.string(),
  date: fields.string(),
  start: fields.date(),
  durationMinutes: fields.number(),
  userUid: fields.string(),
  customerName: fields.string(),
  customerPhone: fields.string(),
  idempotencyKey: fields.string(),
  status: fields.lower(),
  price: fields.number(),
  platformFee: fields.number(),
  amount: fields.number(),
  commission: fields.number(),
  ownerShare: fields.number(),
  orderId: fields.string(),
  paymentId: fields.string(),
  paidAt: fields.date(),
  holdExpiresAt: fields.date(),
  confirmedAt: fields.date(),
  refundStatus: fields.lower(),
  refundAmount: fields.number(),
  refundId: fields.string(),
  refundedAt: fields.date(),
  cancelledBy: fields.lower(),
  cancelReason: fields.string(),
  cancelledAt: fields.date(),
  completedAt: fields.date(),
  completedBy: fields.lower(),
  payoutStatus: fields.lower(),
  createdAt: fields.date(),
  updatedAt: fields.date(),
});

export const normalizeTurfBooking = (data) => bookingReadSchema.parse(data);

const rupees = () => z.number().min(0).max(1_000_000);

const bookingFields = {
  turfId: z.string().min(1),
  turfName: z.string().min(1),
  ownerId: z.string().min(1).nullable(),
  slotId: z.string().min(1),
  court: z.string().min(1).max(60),
  sport: z.string().min(1).max(60).nullable(),
  format: z.string().min(1).max(60).nullable(),
  /** India date of the slot, YYYY-MM-DD. */
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  start: z.date(),
  durationMinutes: z.number().int().min(15).max(600),
  userUid: z.string().min(1),
  customerName: z.string().min(1).max(100),
  customerPhone: z.string().max(20).nullable(),
  idempotencyKey: z.string().min(1).max(100).nullable(),
  status: z.enum(Object.values(TURF_BOOKING_STATUS)),
  /** Slot price (₹, 0 = free), platform fee and the total charged, fixed at booking. */
  price: rupees(),
  platformFee: rupees(),
  amount: rupees(),
  /** TurfBuddie's commission on the slot price and what the owner is owed (₹). */
  commission: rupees(),
  ownerShare: rupees(),
  orderId: z.string().min(1).nullable(),
  paymentId: z.string().min(1).nullable(),
  paidAt: z.date().nullable(),
  holdExpiresAt: z.date().nullable(),
  /** When it became a real booking (free: at once; paid: when the payment arrived). */
  confirmedAt: z.date().nullable(),
  refundStatus: z.enum(Object.values(TURF_REFUND_STATUS)),
  refundAmount: rupees().nullable(),
  refundId: z.string().min(1).nullable(),
  refundedAt: z.date().nullable(),
  cancelledBy: z.enum(Object.values(TURF_CANCELLED_BY)).nullable(),
  cancelReason: z.string().max(300).nullable(),
  cancelledAt: z.date().nullable(),
  completedAt: z.date().nullable(),
  completedBy: z.enum(['owner', 'admin', 'system']).nullable(),
  payoutStatus: z.enum(Object.values(PAYOUT_STATUS)),
};

export const turfBookingWriteSchema = z.object(bookingFields).strict();
export const turfBookingUpdateSchema = z.object(bookingFields).partial().strict();

// ------------------------------------------------------------------ slots (on the turf)

export const WEEKDAYS = Object.freeze(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']);

/** Most slots one turf may have (active and retired). */
export const TURF_SLOT_LIMIT = 200;

/** A stored slot -> normalized, or null when it is unreadable (skipped). */
export function toTurfSlot(raw) {
  if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string') return null;
  const strings = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []);
  return {
    id: raw.id,
    active: raw.active !== false,
    court: typeof raw.court === 'string' && raw.court ? raw.court : 'Main',
    sports: strings(raw.sports),
    formats: strings(raw.formats),
    days: strings(raw.days).filter((d) => WEEKDAYS.includes(d)),
    start: typeof raw.start === 'string' ? raw.start : '00:00',
    durationMinutes: Number(raw.durationMinutes) || 60,
    capacity: Math.max(1, Number(raw.capacity) || 1),
    price: Math.max(0, Number(raw.price) || 0),
    validFrom: typeof raw.validFrom === 'string' ? raw.validFrom : null,
    validUntil: typeof raw.validUntil === 'string' ? raw.validUntil : null,
    note: typeof raw.note === 'string' ? raw.note : null,
    cancelledDates: strings(raw.cancelledDates),
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : null,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : null,
  };
}

export const turfSlotWriteSchema = z
  .object({
    id: z.string().min(1),
    active: z.boolean(),
    court: z.string().min(1).max(60),
    sports: z.array(z.string().min(1).max(60)).max(20),
    formats: z.array(z.string().min(1).max(60)).max(20),
    days: z.array(z.enum(WEEKDAYS)).min(1).max(7),
    start: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
    durationMinutes: z.number().int().min(15).max(600),
    capacity: z.number().int().min(1).max(50),
    price: z.number().int().min(0).max(100_000),
    validFrom: z.string().nullable(),
    validUntil: z.string().nullable(),
    note: z.string().max(300).nullable(),
    cancelledDates: z.array(z.string()).max(400),
    createdAt: z.string().nullable(),
    updatedAt: z.string().nullable(),
  })
  .strict();

export const turfSlotsWriteSchema = z.array(turfSlotWriteSchema).max(TURF_SLOT_LIMIT);
