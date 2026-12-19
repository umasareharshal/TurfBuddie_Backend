/**
 * Turf slots: what a turf owner offers, stored on the turf (`Turfs/{id}.bookingSlots`).
 *
 *   { id, active, court: 'Pitch A', sports: [] (any), formats: [] (any), days: ['mon', ...],
 *     start: '18:00', durationMinutes, capacity, price (₹, 0 = free),
 *     validFrom / validUntil ('YYYY-MM-DD' or null), note, cancelledDates: ['YYYY-MM-DD'] }
 *
 * A slot on one date is an occurrence. It takes up to `capacity` bookings (capacity 1 for one
 * pitch; more when the same slot is sold on identical pitches). Active slots of the same court
 * may not overlap. Editing or retiring a slot only changes what can be booked from then on:
 * bookings keep the court, time and price they were booked with. To drop a date that has
 * bookings the owner cancels that date (everyone is refunded in full).
 *
 * Older bookings live in `Turfs.timeSlots` (cart, WhatsApp bot, v1 API: hourly labels like
 * "6 PM - 7 PM", no courts). Each one that is active and overlaps an occurrence takes one of its
 * places. In the other direction every active slot booking is mirrored into `Turfs.timeSlots`
 * (one entry per hour it touches, `turfBookingId` set), so those paths see the hours as taken.
 *
 * Pure functions, no I/O.
 */
import { inferSlotDate, isOnSlotDate, toSlotDate } from '#src/modules/bookings/booking-date.js';
import {
  BOOKING_STATUS,
  isActiveBlocking,
  normalizeBooking,
} from '#src/modules/bookings/booking.model.js';
import { addMinutes, fromIst, toIst, toMinutes } from '#src/modules/coaching/trial-time.js';

import { TURF_BOOKING_STATUS, WEEKDAYS } from './turf-booking.model.js';

const DAY_MINUTES = 24 * 60;

/** Weekday ('mon'..'sun') of an India date. */
export const dayOf = (date) => toIst(fromIst(date, '12:00')).day;

/** The instant an occurrence starts. */
export const occurrenceStart = (slot, date) => fromIst(date, slot.start);

/** "19:00" for an 18:00 slot of 60 minutes. */
export function endTime(slot) {
  const end = toMinutes(slot.start) + slot.durationMinutes;
  return `${String(Math.floor(end / 60) % 24).padStart(2, '0')}:${String(end % 60).padStart(2, '0')}`;
}

/** Whether the slot is offered on this India date (ignoring cancelled dates). */
export function scheduledOn(slot, date) {
  return (
    slot.active &&
    slot.days.includes(dayOf(date)) &&
    (!slot.validFrom || date >= slot.validFrom) &&
    (!slot.validUntil || date <= slot.validUntil)
  );
}

/** Whether the slot runs on this India date: scheduled and the date not cancelled. */
export const runsOn = (slot, date) =>
  scheduledOn(slot, date) && !slot.cancelledDates.includes(date);

/** Whether a booking takes one of the occurrence's places now. */
export function holdsPlace(booking, slotId, date, now) {
  if (booking.slotId !== slotId || booking.date !== date) return false;
  if (
    [TURF_BOOKING_STATUS.CONFIRMED, TURF_BOOKING_STATUS.RESCHEDULE_PROPOSED].includes(
      booking.status,
    )
  ) {
    return true;
  }
  return (
    booking.status === TURF_BOOKING_STATUS.AWAITING_PAYMENT &&
    Boolean(booking.holdExpiresAt) &&
    booking.holdExpiresAt > now
  );
}

// ------------------------------------------------------------------ older bookings (timeSlots)

const LABEL_RE =
  /^\s*(\d{1,2})(?::(\d{2}))?\s*(AM|PM)\s*(?:-\s*(\d{1,2})(?::(\d{2}))?\s*(AM|PM))?/i;

const clock = (h, m, ampm) =>
  ((Number(h) % 12) + (ampm.toUpperCase() === 'PM' ? 12 : 0)) * 60 + Number(m ?? 0);

/**
 * Minutes of the day an older booking label covers: "6 PM - 7 PM" -> { from: 1080, to: 1140 };
 * the short label "6 PM" is one hour. Null when it can't be read.
 */
export function parseSlotLabel(label) {
  const match = LABEL_RE.exec(String(label ?? ''));
  if (!match) return null;
  const from = clock(match[1], match[2], match[3]);
  let to = match[4] ? clock(match[4], match[5], match[6]) : from + 60;
  if (to <= from) to += DAY_MINUTES; // "11 PM - 12 AM"
  return { from, to };
}

const hourLabel = (h) => `${h % 12 === 0 ? 12 : h % 12} ${h % 24 < 12 ? 'AM' : 'PM'}`;

/** The hourly labels ("6 PM - 7 PM") an occurrence touches, like the web app's grid. */
export function hourLabels(slot) {
  const from = toMinutes(slot.start);
  const to = from + slot.durationMinutes;
  const labels = [];
  for (let h = Math.floor(from / 60); h * 60 < to; h += 1) {
    labels.push(`${hourLabel(h)} - ${hourLabel(h + 1)}`);
  }
  return labels;
}

/** Whether an older booking was made for this India date (year inferred like the old code). */
function legacyOnDate(booking, date) {
  const slotDate = toSlotDate(date);
  if (!isOnSlotDate(booking.monthSlot, slotDate)) return false;
  if (!booking.bookingDate) return true; // no year to tell: assume it is this date
  const inferred = inferSlotDate(booking.monthSlot, booking.bookingDate);
  return !inferred || inferred.toISOString().slice(0, 10) === date;
}

/**
 * Older bookings (`Turfs.timeSlots`, not slot-booking mirrors) that take a place on an
 * occurrence: active (confirmed, offline, blocked, unexpired holds), on that date, overlapping.
 */
export function legacyPlaces(legacyRaws, turfId, slot, date, now) {
  const from = toMinutes(slot.start);
  const to = from + slot.durationMinutes;
  let count = 0;
  for (const raw of legacyRaws) {
    if (raw?.turfBookingId) continue;
    const b = normalizeBooking(raw, turfId);
    if (!isActiveBlocking(b, now) || !legacyOnDate(b, date)) continue;
    const range = parseSlotLabel(b.timeSlot);
    if (range && range.from < to && from < range.to) count += 1;
  }
  return count;
}

/** Places taken on an occurrence (slot bookings + older bookings), leaving out `exceptId`. */
export function placesTaken({ bookings, legacy, turfId }, slot, date, now, exceptId) {
  const own = bookings.filter((b) => b.id !== exceptId && holdsPlace(b, slot.id, date, now));
  return own.length + legacyPlaces(legacy, turfId, slot, date, now);
}

/**
 * The turf's `timeSlots` with this booking's mirror entries brought up to date: removed, then
 * written again while the booking holds the slot (pending with its hold expiry, or confirmed),
 * or as completed history.
 */
export function withMirror(legacyRaws, booking) {
  const kept = legacyRaws.filter((raw) => raw?.turfBookingId !== booking.id);
  const status = {
    [TURF_BOOKING_STATUS.AWAITING_PAYMENT]: BOOKING_STATUS.PENDING,
    [TURF_BOOKING_STATUS.CONFIRMED]: BOOKING_STATUS.CONFIRMED,
    [TURF_BOOKING_STATUS.RESCHEDULE_PROPOSED]: BOOKING_STATUS.CONFIRMED,
    [TURF_BOOKING_STATUS.COMPLETED]: BOOKING_STATUS.COMPLETED,
  }[booking.status];
  if (!status) return kept;
  const { daySlot, monthSlot } = toSlotDate(booking.date);
  const minutes = toMinutes(toIst(booking.start).time);
  const labels = hourLabels({
    start: toIst(booking.start).time,
    durationMinutes: Math.min(booking.durationMinutes, DAY_MINUTES - minutes),
  });
  const entries = labels.map((timeSlot) => ({
    turfId: booking.turfId,
    timeSlot,
    daySlot,
    monthSlot,
    status,
    source: 'turf_booking',
    turfBookingId: booking.id,
    slotId: booking.slotId,
    court: booking.court,
    price: booking.price,
    // Per booking, not per hour (the ledger counts a mirror booking's money once).
    commission: booking.commission ?? 0,
    payout: booking.ownerShare ?? booking.price,
    customerName: booking.customerName,
    bookingDate: `${booking.date}T00:00:00.000Z`,
    holdExpiresAt:
      status === BOOKING_STATUS.PENDING && booking.holdExpiresAt
        ? booking.holdExpiresAt.toISOString()
        : null,
  }));
  return [...kept, ...entries];
}

// ------------------------------------------------------------------ owner checks

const datesOverlap = (a, b) =>
  (!a.validUntil || !b.validFrom || a.validUntil >= b.validFrom) &&
  (!b.validUntil || !a.validFrom || b.validUntil >= a.validFrom);

const minutesOverlap = (a, b) =>
  toMinutes(a.start) < toMinutes(b.start) + b.durationMinutes &&
  toMinutes(b.start) < toMinutes(a.start) + a.durationMinutes;

const sameCourt = (a, b) => a.court.trim().toLowerCase() === b.court.trim().toLowerCase();

/** What is wrong with a slot on its own (400), or null. */
export function slotProblem(slot) {
  if (toMinutes(slot.start) % 15 !== 0) {
    return 'Start the slot on the quarter hour (e.g. 18:00, 18:15).';
  }
  if (toMinutes(slot.start) + slot.durationMinutes > DAY_MINUTES) {
    return 'The slot must end by midnight.';
  }
  if (slot.validFrom && slot.validUntil && slot.validFrom > slot.validUntil) {
    return 'validFrom must be on or before validUntil.';
  }
  return null;
}

/** The active slot of the same court this one would overlap (409), or null. */
export function slotClash(slot, otherSlots) {
  if (!slot.active) return null;
  const clash = otherSlots.find(
    (o) =>
      o.active &&
      o.id !== slot.id &&
      sameCourt(o, slot) &&
      o.days.some((d) => slot.days.includes(d)) &&
      datesOverlap(o, slot) &&
      minutesOverlap(o, slot),
  );
  if (!clash) return null;
  const days = WEEKDAYS.filter((d) => clash.days.includes(d) && slot.days.includes(d));
  return `This overlaps the ${clash.start}-${endTime(clash)} slot on ${clash.court} (${days.join(', ')}).`;
}

// ------------------------------------------------------------------ views

/** "₹1,200" or "Free". */
export const priceLabel = (price) => (price > 0 ? `₹${price.toLocaleString('en-IN')}` : 'Free');

/** What customers see of a slot. */
export const slotView = (slot) => ({
  id: slot.id,
  court: slot.court,
  sports: slot.sports,
  formats: slot.formats,
  days: WEEKDAYS.filter((d) => slot.days.includes(d)),
  start: slot.start,
  end: endTime(slot),
  durationMinutes: slot.durationMinutes,
  capacity: slot.capacity,
  price: slot.price,
  priceLabel: priceLabel(slot.price),
  validFrom: slot.validFrom,
  validUntil: slot.validUntil,
  note: slot.note,
});

/** The owner's view: also whether it is active and the cancelled dates ahead. */
export const ownSlotView = (slot, today) => ({
  ...slotView(slot),
  active: slot.active,
  cancelledDates: slot.cancelledDates.filter((d) => d >= today).sort(),
  createdAt: slot.createdAt,
  updatedAt: slot.updatedAt,
});

/** The India dates from `today` for `days` days. */
export function nextDates(today, days) {
  const first = fromIst(today, '12:00');
  return Array.from({ length: days }, (_, i) => toIst(addMinutes(first, i * DAY_MINUTES)).date);
}
