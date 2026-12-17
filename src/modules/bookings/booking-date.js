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
