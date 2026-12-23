/**
 * The turf owner's slots (Partner App, /api/partners/me/...). Admins manage every turf; an
 * owner only the turfs whose `ownerId` is theirs (others answer 404).
 *
 * Every slot change runs in a transaction that takes the turf's booking lock, like bookings do,
 * so a booking in progress can never slip past an overlap check, a capacity change or a
 * cancelled date. Bookings keep the court, time and price they were booked with.
 */
import { randomUUID } from 'node:crypto';

import { runTransaction } from '#src/core/db/transaction.js';
import { BadRequestError, ConflictError, NotFoundError } from '#src/core/errors/index.js';
import { logger } from '#src/core/logger.js';
import { formatIst, toIst } from '#src/modules/coaching/trial-time.js';
import { bookingStats } from '#src/modules/turf-ops/turf-ledger.js';

import { TURF_SLOT_LIMIT } from './turf-booking.model.js';
import { turfBookingsRepository as repo } from './turf-bookings.repository.js';
import { partnerTurf, turfBookingsService } from './turf-bookings.service.js';
import {
  holdsPlace,
  occurrenceStart,
  ownSlotView,
  scheduledOn,
  slotClash,
  slotProblem,
} from './turf-slots.js';

const findSlot = (slots, slotId) => {
  const slot = slots.find((s) => s.id === slotId);
  if (!slot) throw new NotFoundError('Slot not found');
  return slot;
};

/** Refuses a slot that is invalid (400) or overlaps another slot of the same court (409). */
function assertSlot(slot, otherSlots) {
  const problem = slotProblem(slot);
  if (problem) throw new BadRequestError(problem);
  const clash = slotClash(slot, otherSlots);
  if (clash) throw new ConflictError(clash);
}

/** Most places taken on any future date of the slot (a lower capacity must still fit them). */
function mostBooked(bookings, slot, now) {
  const counts = new Map();
  for (const b of bookings) {
    if (b.start <= now || !holdsPlace(b, slot.id, b.date, now)) continue;
    counts.set(b.date, (counts.get(b.date) ?? 0) + 1);
  }
  let most = { count: 0, date: null };
  for (const [date, count] of counts) if (count > most.count) most = { count, date };
  return most;
}

/**
 * Applies `change({ turf, slots, bookings })` -> new slots list in a transaction holding the
 * turf's booking lock. @returns {Promise<object[]>} the slots saved
 */
async function changeSlots(turfId, change) {
  return runTransaction(async (tx) => {
    await repo.readLock(turfId, tx);
    const state = await repo.readTurf(turfId, { tx });
    if (!state) throw new NotFoundError('Turf not found');
    const bookings = await repo.listByTurf(turfId, { tx });
    const slots = change({ ...state, bookings });
    await repo.saveSlots(turfId, slots, { tx });
    repo.touchLock(turfId, tx);
    return slots;
  });
}

const slotsView = (slots, now) => {
  const today = toIst(now).date;
  return slots
    .map((s) => ownSlotView(s, today))
    .sort((a, b) => a.court.localeCompare(b.court) || a.start.localeCompare(b.start));
};

export const turfSlotsService = {
  /**
   * GET /api/partners/me/turfs: the caller's turfs (admins: every turf) with today's counts.
   *
   * The counts come from `Turfs.timeSlots`, where every booking path writes (online orders,
   * slot-booking mirrors, offline bookings). They used to come from `turfBookings` only, so
   * paid online orders and offline bookings never showed in the owner's "today" numbers.
   */
  async listTurfs(identity, now = new Date()) {
    const states = await repo.listTurfs({ ownerId: identity.isAdmin ? null : identity.uid });
    const today = toIst(now).date;
    return states.filter(Boolean).map(({ turf, slots, legacy }) => {
      const stats = bookingStats(turf, legacy, today, now);
      return {
        id: turf.id,
        name: turf.name,
        address: turf.address,
        city: turf.city,
        active: turf.active !== false,
        price: turf.price ?? null,
        imageurl: turf.imageurl || null,
        rating: turf.rating ?? null,
        sports: turf.sport,
        formats: turf.formats,
        amenities: turf.amenities,
        slots: { active: slots.filter((s) => s.active).length, total: slots.length },
        today: stats.today,
        upcoming: stats.upcoming,
      };
    });
  },

  async list(identity, turfId, now = new Date()) {
    const state = await partnerTurf(identity, turfId);
    return { turf: { id: turfId, name: state.turf.name }, slots: slotsView(state.slots, now) };
  },

  /** POST .../slots. Defaults: 60 minutes, capacity 1, free, any sport and format. */
  async create(identity, turfId, body, now = new Date()) {
    await partnerTurf(identity, turfId);
    const at = now.toISOString();
    const slot = {
      id: `tsl_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
      active: true,
      ...body,
      cancelledDates: [],
      createdAt: at,
      updatedAt: at,
    };
    const slots = await changeSlots(turfId, ({ slots: current }) => {
      if (current.length >= TURF_SLOT_LIMIT) {
        throw new ConflictError(
          `A turf can have at most ${TURF_SLOT_LIMIT} slots. Retire unused ones first.`,
        );
      }
      assertSlot(slot, current);
      return [...current, slot];
    });
    return { slot: slotsView([slot], now)[0], slots: slotsView(slots, now) };
  },

  /**
   * PATCH .../slots/:slotId. Applies to new bookings only. `active: false` retires the slot (no
   * new bookings; booked dates still happen: cancel them with cancel-date). Capacity can't go
   * below the places already taken on a future date (409).
   */
  async update(identity, turfId, slotId, patch, now = new Date()) {
    await partnerTurf(identity, turfId);
    let saved;
    await changeSlots(turfId, ({ slots: current, bookings }) => {
      const before = findSlot(current, slotId);
      saved = { ...before, ...patch, updatedAt: now.toISOString() };
      assertSlot(saved, current);
      const booked = mostBooked(bookings, before, now);
      if (saved.capacity < booked.count) {
        throw new ConflictError(
          `${booked.count} bookings are taken on ${booked.date}; capacity can't be lower than that.`,
        );
      }
      return current.map((s) => (s.id === slotId ? saved : s));
    });
    return { slot: slotsView([saved], now)[0] };
  },

  /**
   * POST .../slots/:slotId/cancel-date { date, reason }: the turf can't host this slot that day.
   * The date is closed first (under the lock: no new booking or hold can start), then every
   * booking on it is cancelled in its own transaction: paid ones refunded in full
   * automatically, unpaid holds closed, each customer told on WhatsApp.
   */
  async cancelDate(identity, turfId, slotId, { date, reason }, log = logger, now = new Date()) {
    await partnerTurf(identity, turfId);
    const today = toIst(now).date;
    let slot;
    await changeSlots(turfId, ({ slots: current }) => {
      const found = findSlot(current, slotId);
      if (!scheduledOn({ ...found, active: true }, date)) {
        throw new BadRequestError('This slot does not run on that date.');
      }
      if (occurrenceStart(found, date) <= now) {
        throw new BadRequestError(
          `That date has already started (${formatIst(occurrenceStart(found, date))}).`,
        );
      }
      const cancelledDates = [
        ...new Set([...found.cancelledDates.filter((d) => d >= today), date]),
      ].sort();
      slot = { ...found, cancelledDates, updatedAt: now.toISOString() };
      return current.map((s) => (s.id === slotId ? slot : s));
    });
    const cancelled = await turfBookingsService.cancelOccurrence(
      turfId,
      slot,
      date,
      { reason, by: identity.isAdmin ? 'admin' : 'owner', byUid: identity.uid },
      log,
      now,
    );
    return { slot: slotsView([slot], now)[0], date, cancelledBookings: cancelled };
  },

  /** DELETE .../slots/:slotId/cancel-date/:date: opens the date again (cancelled bookings stay). */
  async reopenDate(identity, turfId, slotId, date, now = new Date()) {
    await partnerTurf(identity, turfId);
    let slot;
    await changeSlots(turfId, ({ slots: current }) => {
      const found = findSlot(current, slotId);
      slot = {
        ...found,
        cancelledDates: found.cancelledDates.filter((d) => d !== date),
        updatedAt: now.toISOString(),
      };
      return current.map((s) => (s.id === slotId ? slot : s));
    });
    return { slot: slotsView([slot], now)[0] };
  },
};
