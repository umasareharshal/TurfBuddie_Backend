/**
 * The bot's fixed daily grid: 15 one-hour slots from 6 AM to 9 PM (ids 1-15), and dates in
 * India time.
 *
 * Bookings are stored with the web app's label ("6 AM - 7 AM"). Older bot bookings used the
 * short label ("6 AM"); both are matched.
 */
import { config } from '#src/config/index.js';
import { BOOKING_STATUS, isActiveBlocking } from '#src/modules/bookings/booking.model.js';

const hourLabel = (h) => `${h % 12 === 0 ? 12 : h % 12} ${h < 12 ? 'AM' : 'PM'}`;
const pad = (h) => String(h).padStart(2, '0');

export const V1_SLOTS = Object.freeze(
  Array.from({ length: 15 }, (_, i) => {
    const hour = 6 + i;
    return Object.freeze({
      id: i + 1,
      time: hourLabel(hour), // "6 AM"
      label: `${hourLabel(hour)} - ${hourLabel(hour + 1)}`, // "6 AM - 7 AM"
      start: `${pad(hour)}:00`,
      end: `${pad(hour + 1)}:00`,
    });
  }),
);

const tidy = (value) =>
  String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .toUpperCase();

export const findSlotById = (id) => V1_SLOTS.find((s) => s.id === Number(id)) ?? null;

/** "6 AM" or "6 AM - 7 AM" -> slot, or null. */
export const findSlotByTime = (time) =>
  V1_SLOTS.find((s) => tidy(s.time) === tidy(time) || tidy(s.label) === tidy(time)) ?? null;

export const bookingMatchesSlot = (booking, slot) =>
  tidy(booking.timeSlot) === tidy(slot.label) || tidy(booking.timeSlot) === tidy(slot.time);

/** Today's date in India, "YYYY-MM-DD". */
export function todayInIndia(now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: config.v1.timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

/** "Today, 23 May" or "Fri, 24 May" (same wording as the old API). */
export function dateLabel(date, now = new Date()) {
  const d = new Date(`${date}T00:00:00Z`);
  const monthDay = d.toLocaleDateString('en-IN', {
    timeZone: 'UTC',
    month: 'short',
    day: 'numeric',
  });
  if (date === todayInIndia(now)) return `Today, ${monthDay}`;
  return `${d.toLocaleDateString('en-IN', { timeZone: 'UTC', weekday: 'short' })}, ${monthDay}`;
}

/**
 * Status of every grid slot on a day from that day's bookings: "booked" (a real booking or an
 * active hold), "blocked" (owner / external block) or "available".
 * @returns {Array<{ slot: typeof V1_SLOTS[number], status: string, booking: object | null }>}
 */
export function slotStates(dayBookings, now = new Date()) {
  return V1_SLOTS.map((slot) => {
    const active = dayBookings.filter(
      (b) => bookingMatchesSlot(b, slot) && isActiveBlocking(b, now),
    );
    const booking = active.find((b) => b.status !== BOOKING_STATUS.BLOCKED) ?? active[0] ?? null;
    let status = 'available';
    if (booking) status = booking.status === BOOKING_STATUS.BLOCKED ? 'blocked' : 'booked';
    return { slot, status, booking };
  });
}
