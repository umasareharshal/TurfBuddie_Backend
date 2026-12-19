/**
 * The hourly day grid of a turf as the web app and the customer app book it: `Turfs.timeSlots`
 * entries with labels like "9 AM - 10 AM" (see docs/db-structure.md). Every booking path writes
 * there (online orders, slot-booking mirrors, offline bookings, blocks, the WhatsApp bot), so
 * this one source decides whether an hour is free.
 *
 * Pure functions: no Firestore, no clock (callers pass `now`).
 */
import { toIst } from '#src/modules/coaching/trial-time.js';
import {
  inferSlotDate,
  isOnSlotDate,
  sameSlotLabel,
  toSlotDate,
} from '#src/modules/bookings/booking-date.js';
import { BOOKING_STATUS, isActiveBlocking } from '#src/modules/bookings/booking.model.js';
import { parseSlotLabel } from '#src/modules/turf-bookings/turf-slots.js';

/** What an hour is on a date. */
export const HOUR_STATE = Object.freeze({
  AVAILABLE: 'available',
  BOOKED: 'booked', // a paid online booking or an offline booking
  HELD: 'held', // an unpaid online checkout or split payment still running (frees itself)
  DISABLED: 'disabled', // closed by the owner / admin (or an external block)
});

const hourText = (h) => `${h % 12 === 0 ? 12 : h % 12} ${h % 24 < 12 ? 'AM' : 'PM'}`;

/** "9 AM - 10 AM" for hour 9 (the web app's spelling). */
export const hourLabel = (h) => `${hourText(h)} - ${hourText(h + 1)}`;

/**
 * A one-hour label in the web app's spelling, or null. Accepts "9 AM - 10 AM", "9am-10am",
 * "09:00 AM - 10:00 AM" and the bot's short "9 AM".
 */
export function normalizeHourLabel(label) {
  const parsed = parseSlotLabel(label);
  if (!parsed || parsed.from % 60 !== 0 || parsed.to - parsed.from !== 60) return null;
  return hourLabel(parsed.from / 60);
}

/** Start hour (0-23) of a normalized label. */
export const startHour = (label) => parseSlotLabel(label).from / 60;

/** The grid's labels from `startHourOfDay` up to (not including) `endHourOfDay`. */
export function gridLabels(startHourOfDay, endHourOfDay) {
  const labels = [];
  for (let h = startHourOfDay; h < endHourOfDay; h += 1) labels.push(hourLabel(h));
  return labels;
}

/**
 * Whether a stored entry is for this India date ("YYYY-MM-DD"). monthSlot has no year, so the
 * year is inferred from when the booking was made (an old "19 Dec" does not block next year).
 */
export function isOnDate(booking, date) {
  if (!isOnSlotDate(booking.monthSlot, toSlotDate(date))) return false;
  if (!booking.bookingDate) return true;
  const inferred = inferSlotDate(booking.monthSlot, booking.bookingDate);
  return !inferred || inferred.toISOString().slice(0, 10) === date;
}

/** A block the owner / admin can lift: no hold expiry, not a split-payment hold. */
export const isManualBlock = (b) =>
  b.status === BOOKING_STATUS.BLOCKED && !b.holdExpiresAt && !b.splitGroupId;

/** State of an active entry. */
export function entryState(b) {
  if (b.status === BOOKING_STATUS.CONFIRMED || b.status === BOOKING_STATUS.BOOKED_OFFLINE) {
    return HOUR_STATE.BOOKED;
  }
  if (isManualBlock(b)) return HOUR_STATE.DISABLED;
  return HOUR_STATE.HELD; // pending checkout, split-payment hold
}

const PRIORITY = [HOUR_STATE.BOOKED, HOUR_STATE.HELD, HOUR_STATE.DISABLED];

/**
 * The state of each label on `date`: the entry that takes it (booked before held before
 * disabled), from the turf's normalized bookings.
 * @returns {Map<string, { state: string, entry: object | null }>}
 */
export function hourStates(bookings, date, labels, now) {
  const active = bookings.filter((b) => isOnDate(b, date) && isActiveBlocking(b, now));
  const result = new Map();
  for (const label of labels) {
    const here = active.filter((b) => sameSlotLabel(b.timeSlot, label));
    let entry = null;
    for (const state of PRIORITY) {
      entry = here.find((b) => entryState(b) === state) ?? null;
      if (entry) break;
    }
    result.set(label, { state: entry ? entryState(entry) : HOUR_STATE.AVAILABLE, entry });
  }
  return result;
}

/** Labels of active entries on `date` that are outside `labels` (shown so nothing hides). */
export function extraLabels(bookings, date, labels, now) {
  const extra = new Set();
  for (const b of bookings) {
    if (!isOnDate(b, date) || !isActiveBlocking(b, now)) continue;
    const label = normalizeHourLabel(b.timeSlot);
    if (label && !labels.some((l) => sameSlotLabel(l, label))) extra.add(label);
  }
  return [...extra];
}

/** India date and minutes past midnight of an instant. */
export function istNow(now) {
  const { date, time } = toIst(now);
  const [h, m] = time.split(':').map(Number);
  return { date, minutes: h * 60 + m };
}

/** Whether the hour has already ended (India time). */
export function hourEnded(date, label, now) {
  const today = istNow(now);
  if (date !== today.date) return date < today.date;
  return (startHour(label) + 1) * 60 <= today.minutes;
}
