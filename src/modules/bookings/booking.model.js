/**
 * A booking is NOT a Firestore document: it is a map inside the `Turfs/{id}.timeSlots` array.
 * See docs/db-structure.md.
 */
import { FieldValue } from 'firebase-admin/firestore';
import { z } from 'zod';

import { fields } from '#src/core/db/fields.js';

import { parseMonthSlot } from './booking-date.js';

export const BOOKING_STATUS = Object.freeze({
  PENDING: 'pending',
  CONFIRMED: 'confirmed',
  BOOKED_OFFLINE: 'booked_offline',
  BLOCKED: 'blocked',
  CANCELLED: 'cancelled',
  COMPLETED: 'completed',
});

/** Statuses that make a slot unavailable (all existing routes agree on these four). */
export const BLOCKING_STATUSES = Object.freeze([
  BOOKING_STATUS.CONFIRMED,
  BOOKING_STATUS.PENDING,
  BOOKING_STATUS.BLOCKED,
  BOOKING_STATUS.BOOKED_OFFLINE,
]);

/** Owner payout status, stored as display text. */
export const PAYOUT_STATUS = Object.freeze({
  NOT_PAID: 'Not Paid to Owner',
  PAID: 'Paid to Owner',
  COLLECTED_BY_OWNER: 'Collected by Owner',
});

const bookingReadSchema = z
  .object({
    turfId: fields.string(),
    timeSlot: fields.string(),
    daySlot: fields.string(),
    monthSlot: fields.string(),
    status: fields.lower(), // "Confirmed" in old docs
    userUid: fields.string(), // a uid, or "offline" / "owner_<id>" / "whatsapp_<phone>"
    price: fields.number(),
    commission: fields.number(),
    commision: fields.number(), // typo used by older docs
    payout: fields.number(),
    platformFees: fields.number(),
    paid: fields.string(),
    transactionId: fields.string(),
    splitGroupId: fields.string(),
    refCode: fields.string(),
    paymentLink: fields.string(),
    source: fields.string(),
    bookedBy: fields.string(),
    blockedBy: fields.string(),
    blockedVia: fields.string(),
    paymentMethod: fields.string(),
    paymentStatus: fields.string(),
    notes: fields.string(),
    customerName: fields.string(),
    customerPhone: fields.string(),
    userDetails: fields.map(),
    bookingDate: fields.date(), // Timestamp or ISO string
    cancelledAt: fields.date(),
    holdExpiresAt: fields.date(),
    originalAmount: fields.number(),
    deductedAmount: fields.number(),
    refundAmount: fields.number(),
    refundStatus: fields.string(),
  })
  .transform(({ commision, ...booking }) => ({
    ...booking,
    commission: booking.commission ?? commision,
    slotDate: parseMonthSlot(booking.monthSlot),
  }));

/**
 * Normalizes one stored booking map. The stored map stays available as `booking.raw`
 * (non-enumerable) so it can be written back unchanged.
 * @param {object} raw
 * @param {string} [turfId] fills `turfId` for old bookings that do not store it
 */
export function normalizeBooking(raw, turfId) {
  const booking = bookingReadSchema.parse(raw ?? {});
  if (!booking.turfId && turfId) booking.turfId = turfId;
  Object.defineProperty(booking, 'raw', { value: raw ?? {}, enumerable: false });
  return booking;
}

export const isBlocking = (booking) => BLOCKING_STATUSES.includes(booking.status);

/**
 * Temporary holds expire: split-payment holds ("blocked") and unpaid WhatsApp bookings
 * ("pending") carry `holdExpiresAt` and only reserve the slot until then (30 minutes).
 * Bookings and blocks without an expiry never expire.
 */
export function isHoldActive(booking, now = new Date()) {
  const holdStatuses = [BOOKING_STATUS.BLOCKED, BOOKING_STATUS.PENDING];
  if (!holdStatuses.includes(booking.status) || !booking.holdExpiresAt) return true;
  return booking.holdExpiresAt.getTime() > now.getTime();
}

/** Takes the slot right now: a blocking status and not an expired hold. */
export const isActiveBlocking = (booking, now = new Date()) =>
  isBlocking(booking) && isHoldActive(booking, now);

/** Booking fields that are safe to show publicly (no customer names, phones or payments). */
export const PUBLIC_BOOKING_FIELDS = Object.freeze([
  'turfId',
  'timeSlot',
  'timeSlots',
  'daySlot',
  'monthSlot',
  'status',
  'holdExpiresAt',
]);

const isFieldValue = (value) => value instanceof FieldValue;

/**
 * Shape required for NEW bookings. Extra fields (price, userDetails, ...) are allowed.
 * FieldValue sentinels (e.g. serverTimestamp) are rejected: Firestore does not allow them
 * inside array elements. Use Timestamp.now() instead.
 */
export const bookingWriteSchema = z
  .looseObject({
    turfId: z.string().min(1),
    timeSlot: z.string().min(1),
    daySlot: z.string().min(1),
    monthSlot: z.string().regex(/^\d{1,2} [A-Z][a-z]{2}$/, 'must look like "23 May"'),
    status: z.enum(Object.values(BOOKING_STATUS)),
  })
  .refine((booking) => !Object.values(booking).some(isFieldValue), {
    message: 'FieldValue sentinels are not allowed inside timeSlots[] items',
  });
