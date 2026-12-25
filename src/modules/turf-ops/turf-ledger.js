/**
 * Bookings and revenue of turfs, read from `Turfs.timeSlots` (where every booking path writes:
 * online orders, slot-booking mirrors, offline bookings, the WhatsApp bot). One stored entry is
 * one hour; entries of one booking are grouped. Revenue is computed from the stored entries on
 * every read, so it can never drift from the bookings. Pure functions.
 */
import { inferSlotDate, parseMonthSlot } from '#src/modules/bookings/booking-date.js';
import { BOOKING_STATUS, normalizeBooking } from '#src/modules/bookings/booking.model.js';

import { normalizeHourLabel, startHour } from './turf-schedule.js';

export const BOOKING_SOURCE = Object.freeze({ ONLINE: 'online', OFFLINE: 'offline' });

/** Payment state of a booking as the owner and admin read it. */
export const LEDGER_PAYMENT = Object.freeze({
  PAID: 'paid', // paid online, or collected at the turf
  DUE: 'due', // offline, to be paid at the venue
  CANCELLED: 'cancelled',
});

/** Entry statuses that are real bookings (blocks and unpaid holds are not). */
export const LEDGER_STATUSES = Object.freeze([
  BOOKING_STATUS.CONFIRMED,
  BOOKING_STATUS.BOOKED_OFFLINE,
  BOOKING_STATUS.COMPLETED,
  BOOKING_STATUS.CANCELLED,
]);

const round2 = (n) => Math.round(n * 100) / 100;
const num = (v) => (Number.isFinite(v) ? v : 0);

/** India date ("YYYY-MM-DD") the entry is played on, or null for unreadable old entries. */
export function entryDate(b, now = new Date()) {
  if (!parseMonthSlot(b.monthSlot)) return null;
  const d = inferSlotDate(b.monthSlot, b.bookingDate ?? now);
  return d ? d.toISOString().slice(0, 10) : null;
}

const isOffline = (b) =>
  b.status === BOOKING_STATUS.BOOKED_OFFLINE || Boolean(b.raw?.offlineBookingId);

/** The entries of one booking share this key. */
function groupKey(b) {
  const raw = b.raw ?? {};
  return (
    raw.orderId ||
    raw.turfBookingId ||
    raw.offlineBookingId ||
    (b.transactionId && !b.transactionId.startsWith('block_') ? b.transactionId : null) ||
    `${b.turfId}|${b.monthSlot}|${b.timeSlot}|${b.userUid ?? ''}`
  );
}

function paymentOf(b) {
  if (b.status === BOOKING_STATUS.CANCELLED) return LEDGER_PAYMENT.CANCELLED;
  if (isOffline(b) && b.paymentStatus === 'pay_at_venue') return LEDGER_PAYMENT.DUE;
  return LEDGER_PAYMENT.PAID;
}

/**
 * Groups stored entries into bookings.
 * @param {Array<object>} entries normalized bookings with `turfName` (bookingsRepository.listAll)
 * @param {Map<string, { ownerId?: string | null }>} turfs by id
 */
export function toLedger(entries, turfs, now = new Date()) {
  const groups = new Map();
  for (const b of entries) {
    if (!LEDGER_STATUSES.includes(b.status)) continue;
    const key = `${b.turfId}|${groupKey(b)}`;
    const group = groups.get(key) ?? [];
    group.push(b);
    groups.set(key, group);
  }
  return [...groups.entries()].map(([key, group]) => {
    const first = group[0];
    const raw = first.raw ?? {};
    // Slot-booking mirrors repeat the booking's price on each hour: count it once.
    const perBooking = Boolean(raw.turfBookingId);
    const billed = perBooking ? [first] : group;
    const amount = round2(billed.reduce((s, b) => s + num(b.price), 0));
    // Commission is taken only on payments made online through the app: an offline (venue)
    // booking never carries one, whatever an old stored entry says.
    const commission = isOffline(first)
      ? 0
      : round2(billed.reduce((s, b) => s + num(b.commission), 0));
    const timeSlots = [...new Set(group.map((b) => normalizeHourLabel(b.timeSlot) ?? b.timeSlot))];
    timeSlots.sort(
      (a, b) =>
        (normalizeHourLabel(a) ? startHour(a) : 99) - (normalizeHourLabel(b) ? startHour(b) : 99),
    );
    const details = first.userDetails ?? {};
    const registered = first.userUid && !/^(offline|owner_|admin_|whatsapp_)/.test(first.userUid);
    return {
      id: key.slice(key.indexOf('|') + 1),
      turfId: first.turfId,
      turfName: first.turfName ?? null,
      ownerId: turfs.get(first.turfId)?.ownerId ?? null,
      date: entryDate(first, now),
      monthSlot: first.monthSlot ?? null,
      timeSlots,
      slotCount: timeSlots.length,
      source: isOffline(first) ? BOOKING_SOURCE.OFFLINE : BOOKING_SOURCE.ONLINE,
      channel: first.source ?? null, // app, turf_booking, offline, whatsapp, ...
      status: first.status,
      customer: {
        name: first.customerName || details.name || null,
        phone: first.customerPhone || details.phone || null,
        email: raw.customerEmail || details.email || null,
        userUid: registered ? first.userUid : null,
        type: registered ? 'registered' : 'guest',
      },
      payment: {
        status: paymentOf(first),
        method: first.paymentMethod ?? (isOffline(first) ? null : 'online'),
        amount,
        platformCommission: commission,
        ownerEarning: round2(amount - commission),
        transactionId: first.transactionId ?? null,
        payout: first.paid ?? null, // owner payout status text
      },
      notes: first.notes ?? null,
      bookedBy: raw.bookedByRole ?? (isOffline(first) ? (first.bookedBy ?? null) : 'customer'),
      bookedAt: first.bookingDate ? first.bookingDate.toISOString() : null,
    };
  });
}

/** Keeps the bookings matching the filters (all optional). */
export function filterLedger(rows, { from, to, turfId, ownerId, source, paymentStatus, status }) {
  return rows.filter(
    (r) =>
      (!from || (r.date && r.date >= from)) &&
      (!to || (r.date && r.date <= to)) &&
      (!turfId || r.turfId === turfId) &&
      (!ownerId || r.ownerId === ownerId) &&
      (!source || r.source === source) &&
      (!paymentStatus || r.payment.status === paymentStatus) &&
      (!status || r.status === status),
  );
}

/** Newest date first, then by first hour. */
export function sortLedger(rows) {
  const hour = (r) =>
    r.timeSlots[0] && normalizeHourLabel(r.timeSlots[0]) ? startHour(r.timeSlots[0]) : 99;
  return rows.sort((a, b) => (b.date ?? '').localeCompare(a.date ?? '') || hour(a) - hour(b));
}

function totals(rows) {
  const live = rows.filter((r) => r.payment.status !== LEDGER_PAYMENT.CANCELLED);
  const onlineRows = live.filter((r) => r.source === BOOKING_SOURCE.ONLINE);
  const offlineRows = live.filter((r) => r.source === BOOKING_SOURCE.OFFLINE);
  const sum = (list, pick) => round2(list.reduce((s, r) => s + pick(r), 0));
  const online = sum(onlineRows, (r) => r.payment.amount);
  const offline = sum(offlineRows, (r) => r.payment.amount);
  // Commission is computed on the online (app) payments only; offline revenue is kept apart.
  const platformCommission = sum(onlineRows, (r) => r.payment.platformCommission);
  const netOnline = round2(online - platformCommission);
  return {
    bookings: live.length,
    slotsBooked: live.reduce((s, r) => s + r.slotCount, 0),
    cancelled: rows.length - live.length,
    revenue: {
      total: round2(online + offline),
      online,
      offline,
      collected: sum(
        live.filter((r) => r.payment.status === LEDGER_PAYMENT.PAID),
        (r) => r.payment.amount,
      ),
      due: sum(
        live.filter((r) => r.payment.status === LEDGER_PAYMENT.DUE),
        (r) => r.payment.amount,
      ),
      platformCommission,
      // Online payout owed to the owner: online minus the commission on it.
      netOnline,
      // Everything the owner earns: online payout plus offline revenue (no commission on it).
      ownerEarnings: round2(netOnline + offline),
    },
  };
}

/** Totals plus a per-turf breakdown. */
export function summarize(rows) {
  const byTurf = new Map();
  for (const r of rows) {
    const list = byTurf.get(r.turfId) ?? [];
    list.push(r);
    byTurf.set(r.turfId, list);
  }
  const all = totals(rows);
  return {
    ...all,
    turfsBooked: [...byTurf.values()].filter((list) => totals(list).bookings > 0).length,
    byTurf: [...byTurf.entries()]
      .map(([turfId, list]) => ({
        turfId,
        turfName: list[0].turfName,
        ownerId: list[0].ownerId,
        ...totals(list),
      }))
      .sort((a, b) => b.revenue.total - a.revenue.total),
  };
}

/**
 * Booking counts of one turf from its stored `Turfs.timeSlots` (online orders, slot-booking
 * mirrors, offline bookings: the same entries the ledger reads), for the owner's turf list and
 * turf details. `today` is the India date ("YYYY-MM-DD").
 * @param {{ id: string, name?: string | null, ownerId?: string | null }} turf
 * @param {object[]} legacyRaws the turf's stored timeSlots
 */
export function bookingStats(turf, legacyRaws, today, now = new Date()) {
  const entries = legacyRaws
    .filter((raw) => raw && typeof raw === 'object')
    .map((raw) => Object.assign(normalizeBooking(raw, turf.id), { turfName: turf.name ?? null }));
  const rows = toLedger(entries, new Map([[turf.id, turf]]), now);
  const todays = rows.filter((r) => r.date === today);
  const upcoming = rows.filter(
    (r) => r.date && r.date >= today && r.payment.status !== LEDGER_PAYMENT.CANCELLED,
  );
  const live = (list) => list.filter((r) => r.payment.status !== LEDGER_PAYMENT.CANCELLED);
  const sum = (list) => round2(list.reduce((s, r) => s + r.payment.amount, 0));
  return {
    today: {
      date: today,
      bookings: live(todays).length,
      online: live(todays).filter((r) => r.source === BOOKING_SOURCE.ONLINE).length,
      offline: live(todays).filter((r) => r.source === BOOKING_SOURCE.OFFLINE).length,
      slotsBooked: live(todays).reduce((s, r) => s + r.slotCount, 0),
      cancelled: todays.length - live(todays).length,
      revenue: sum(live(todays)),
    },
    upcoming: {
      bookings: upcoming.length,
      slotsBooked: upcoming.reduce((s, r) => s + r.slotCount, 0),
    },
  };
}
