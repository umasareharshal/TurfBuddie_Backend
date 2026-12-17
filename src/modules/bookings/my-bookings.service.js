/**
 * GET /api/bookings/me: the logged-in player's turf bookings (web "My bookings" page and the
 * Android app). Bookings are embedded in turf documents (`Turfs.timeSlots`), so this reads the
 * turfs on the server and returns only the caller's own bookings, with the turf details the
 * page shows. Before, the web page downloaded every turf with every customer's bookings.
 */
import { inferSlotDate } from './booking-date.js';
import { BOOKING_STATUS, isHoldActive } from './booking.model.js';
import { bookingsRepository } from './bookings.repository.js';

const IST_OFFSET_MS = 330 * 60_000;

/** "YYYY-MM-DD" of an instant in India. */
const istDate = (instant) => new Date(instant.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);

/** Start hour (0-23) of a slot label like "6 PM - 7 PM"; 99 when it can't be read. */
export function slotStartHour(label) {
  const m = /^\s*(\d{1,2})(?::\d{2})?\s*(AM|PM)/i.exec(String(label ?? ''));
  if (!m) return 99;
  const hour = Number(m[1]) % 12;
  return m[2].toUpperCase() === 'PM' ? hour + 12 : hour;
}

const iso = (d) => (d instanceof Date && !Number.isNaN(d.getTime()) ? d.toISOString() : null);

/** One booking as the player sees it (no commission, payout or other customers' data). */
function bookingView(b) {
  const playDate = inferSlotDate(b.monthSlot, b.bookingDate);
  return {
    id: `${b.turfId}_${b.monthSlot ?? ''}_${b.timeSlot ?? ''}_${b.transactionId ?? ''}`,
    turf: {
      id: b.turfId,
      name: b.turf?.name ?? null,
      imageurl: b.turf?.imageurl ?? null,
      address: b.turf?.address ?? null,
      rating: b.turf?.rating ?? null,
    },
    timeSlot: b.timeSlot ?? null,
    date: playDate ? playDate.toISOString().slice(0, 10) : null,
    daySlot: b.daySlot ?? null,
    monthSlot: b.monthSlot ?? null,
    status: b.status ?? null,
    price: b.price ?? null,
    transactionId: b.transactionId ?? null,
    splitGroupId: b.splitGroupId ?? null,
    holdExpiresAt: iso(b.holdExpiresAt),
    bookedAt: iso(b.bookingDate),
    cancelledAt: iso(b.cancelledAt),
  };
}

/**
 * A slot held for a checkout the player is paying in full right now (no split group): not a
 * booking yet, so it is not listed (a split waiting for teammates is).
 */
const isCheckoutHold = (b) => b.status === BOOKING_STATUS.PENDING && !b.splitGroupId;

/**
 * Splits bookings into upcoming (play date today or later, not cancelled; soonest first) and
 * past (newest first). Unpaid holds that expired are left out: they never became bookings.
 */
export function myBookingsView(bookings, now = new Date()) {
  const today = istDate(now);
  const views = bookings.filter((b) => isHoldActive(b, now) && !isCheckoutHold(b)).map(bookingView);
  const key = (v) =>
    `${v.date ?? '0000-00-00'} ${String(slotStartHour(v.timeSlot)).padStart(2, '0')}`;
  const upcoming = views
    .filter((v) => v.date && v.date >= today && v.status !== BOOKING_STATUS.CANCELLED)
    .sort((a, b) => key(a).localeCompare(key(b)));
  const upcomingIds = new Set(upcoming.map((v) => v.id));
  const past = views
    .filter((v) => !upcomingIds.has(v.id))
    .sort((a, b) => key(b).localeCompare(key(a)));
  return { upcoming, past, total: views.length };
}

export const myBookingsService = {
  async list(uid, now = new Date()) {
    return myBookingsView(await bookingsRepository.listByUser(uid), now);
  },
};
