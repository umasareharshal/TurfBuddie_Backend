/**
 * Booking dates as stored in production:
 *   monthSlot "23 May"  (day + short month, NO year)   <- used to match a booking to a date
 *   daySlot   "Friday"  (weekday; older docs store the day number "23")
 *
 * Every existing write path computes these in UTC (the Next.js API ran on Vercel in UTC),
 * so these helpers use UTC too.
 */
import { toDate } from '#src/core/db/dates.js';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/**
 * @typedef {object} SlotDate
 * @property {number} day        1-31
 * @property {string} month      short month, e.g. "May"
 * @property {string} monthSlot  e.g. "23 May"
 * @property {string} daySlot    weekday, e.g. "Friday"
 */

/**
 * @param {string | Date} input "YYYY-MM-DD", an ISO string or a Date
 * @returns {SlotDate | null}
 */
export function toSlotDate(input) {
  const date =
    typeof input === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(input)
      ? new Date(`${input}T00:00:00Z`)
      : toDate(input);
  if (!date) return null;

  const day = date.getUTCDate();
  const month = MONTHS[date.getUTCMonth()];
  return { day, month, monthSlot: `${day} ${month}`, daySlot: WEEKDAYS[date.getUTCDay()] };
}

/**
 * Parses a stored monthSlot. Returns null for values without a day (some old pending
 * WhatsApp bookings store only "Jun").
 * @returns {{ day: number, month: string } | null}
 */
export function parseMonthSlot(monthSlot) {
  if (typeof monthSlot !== 'string') return null;
  const parts = monthSlot.trim().split(/\s+/);
  if (parts.length !== 2) return null;
  const day = Number.parseInt(parts[0], 10);
  if (!Number.isInteger(day) || day < 1 || day > 31) return null;
  return { day, month: parts[1] };
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The date a booking is played on. monthSlot has no year, so the year is taken from when the
 * booking was made; a slot more than a month before that date is in the next year (booked in
 * December for January). @returns {Date | null} midnight UTC of the slot date
 */
export function inferSlotDate(monthSlot, bookedAt) {
  const parsed = parseMonthSlot(monthSlot);
  if (!parsed) return null;
  const month = MONTHS.findIndex((m) => m.toLowerCase() === parsed.month.slice(0, 3).toLowerCase());
  if (month === -1) return null;

  const reference =
    bookedAt instanceof Date && !Number.isNaN(bookedAt.getTime()) ? bookedAt : new Date();
  let year = reference.getUTCFullYear();
  if (Date.UTC(year, month, parsed.day) < reference.getTime() - 31 * DAY_MS) year += 1;
  return new Date(Date.UTC(year, month, parsed.day));
}

const tidyLabel = (value) =>
  String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .toUpperCase();

/**
 * True when two slot labels name the same hour: "9 AM - 10 AM" matches "9 AM - 10 AM" and the
 * short label "9 AM" used by older WhatsApp bookings.
 */
export function sameSlotLabel(a, b) {
  const left = tidyLabel(a);
  const right = tidyLabel(b);
  if (!left || !right) return false;
  return left === right || left === right.split(' - ')[0] || right === left.split(' - ')[0];
}

/** True when a stored monthSlot falls on the given date (month compared case-insensitively). */
export function isOnSlotDate(monthSlot, slotDate) {
  const parsed = parseMonthSlot(monthSlot);
  return (
    parsed !== null &&
    slotDate !== null &&
    parsed.day === slotDate.day &&
    parsed.month.toLowerCase() === slotDate.month.toLowerCase()
  );
}

/** "YYYY-MM-DD" of a Date, a "YYYY-MM-DD" string or an ISO date-time, or null. */
export function toIsoDay(input) {
  if (typeof input === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(input)) return input;
  const date = toDate(input);
  return date ? date.toISOString().slice(0, 10) : null;
}

/**
 * The date ("YYYY-MM-DD") a stored monthSlot ("23 May") is played on, with the year inferred
 * from `reference` (when the booking was made; for a new booking: now). See inferSlotDate.
 */
export function slotDayOf(monthSlot, reference = new Date()) {
  const inferred = inferSlotDate(monthSlot, reference);
  return inferred ? inferred.toISOString().slice(0, 10) : null;
}

/**
 * Whether a stored booking is played on `date` ("YYYY-MM-DD"). monthSlot has no year, so the
 * year is inferred from when the booking was made (`bookingDate`): a booking for "20 Dec" made
 * last December does not take this December's hour. Entries without a bookingDate (no year to
 * tell) match on day and month alone, the safe side for availability.
 *
 * Every availability check uses this (orders, cart, public availability, slot bookings, the
 * owner / admin schedule, v1, the WhatsApp bot), so customers and owners always agree on
 * whether an hour is free.
 */
export function isOnBookingDate(booking, date) {
  const day = toIsoDay(date);
  if (!day || !isOnSlotDate(booking?.monthSlot, toSlotDate(day))) return false;
  if (!booking.bookingDate) return true;
  const played = slotDayOf(booking.monthSlot, booking.bookingDate);
  return !played || played === day;
}
