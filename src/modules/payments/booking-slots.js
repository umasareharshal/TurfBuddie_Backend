/** Slot helpers shared by checkout and split payments. */
import { BadRequestError } from '#src/core/errors/index.js';
import {
  isOnBookingDate,
  parseMonthSlot,
  sameSlotLabel,
  slotDayOf,
  toSlotDate,
} from '#src/modules/bookings/booking-date.js';
import { isActiveBlocking } from '#src/modules/bookings/booking.model.js';

/**
 * Accepts the web app's `daySlot` + `monthSlot` ("Friday", "23 May") or a plain `date`
 * (YYYY-MM-DD, Android). @returns {{ daySlot: string, monthSlot: string }}
 */
export function resolveSlotDay({ date, daySlot, monthSlot }) {
  if (date) {
    const slotDate = toSlotDate(date);
    if (!slotDate) throw new BadRequestError('date must be YYYY-MM-DD');
    return { daySlot: slotDate.daySlot, monthSlot: slotDate.monthSlot };
  }
  if (!monthSlot || !daySlot || !parseMonthSlot(monthSlot)) {
    throw new BadRequestError('Missing booking date');
  }
  return { daySlot, monthSlot };
}

/**
 * Is `label` on the day `monthSlot` taken by an active booking (other than `ignore`)?
 * The day is the next `monthSlot` from `now` (bookings are made for the coming days), and each
 * stored booking is matched with its own year (isOnBookingDate), the same rule the owner /
 * admin schedule and slot bookings use: last year's booking on that day and hour no longer
 * takes it.
 */
export function slotTaken(bookings, monthSlot, label, ignore = () => false, now = new Date()) {
  if (!parseMonthSlot(monthSlot)) return false;
  const day = slotDayOf(monthSlot, now);
  return bookings.some(
    (b) =>
      !ignore(b) &&
      isOnBookingDate(b, day) &&
      sameSlotLabel(b.timeSlot, label) &&
      isActiveBlocking(b, now),
  );
}

const sameText = (a, b) => String(a).trim().toLowerCase() === String(b).trim().toLowerCase();

/**
 * The turf's own spelling of a chosen sport / format ("football" -> "Football"), or null when
 * none was chosen. Turfs that list no options accept the value as sent.
 * @param {string | null | undefined} value
 * @param {string[]} options the turf's `sport` / `formats`
 * @param {'sport' | 'format'} label
 */
export function matchTurfOption(value, options, label) {
  if (!value) return null;
  if (!options?.length) return value;
  const match = options.find((option) => sameText(option, value));
  if (!match) throw new BadRequestError(`This turf does not offer ${label} "${value}"`);
  return match;
}
