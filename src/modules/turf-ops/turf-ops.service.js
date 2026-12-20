/**
 * Turf owner / admin operations on the hourly grid (`Turfs.timeSlots`): the day schedule,
 * disabling and enabling hours, offline (walk-in / phone) bookings, and the bookings + revenue
 * ledger. An owner works on their own turfs; an admin on any turf (same code, `isAdmin`).
 *
 * Every write runs in one Firestore transaction that reads the turf's bookings first and writes
 * the same document, so two writers (an online checkout, an offline booking, a block) can never
 * take the same hour: Firestore retries the later transaction on the fresh bookings.
 */
import { randomUUID } from 'node:crypto';

import { Timestamp } from 'firebase-admin/firestore';

import { config } from '#src/config/index.js';
import { runTransaction } from '#src/core/db/transaction.js';
import { BadRequestError, ConflictError, NotFoundError } from '#src/core/errors/index.js';
import { toSlotDate } from '#src/modules/bookings/booking-date.js';
import {
  BOOKING_STATUS,
  PAYOUT_STATUS,
  normalizeBooking,
} from '#src/modules/bookings/booking.model.js';
import { bookingsRepository } from '#src/modules/bookings/bookings.repository.js';
import { roleNotifications } from '#src/modules/notifications/role-notifications.js';
import { turfsRepository } from '#src/modules/turfs/turfs.repository.js';
import { usersRepository } from '#src/modules/users/users.repository.js';
import { toIndianMobileE164 } from '#src/modules/users/phone.js';

import { filterLedger, sortLedger, summarize, toLedger } from './turf-ledger.js';
import {
  HOUR_STATE,
  extraLabels,
  gridLabels,
  hourEnded,
  hourStates,
  isManualBlock,
  isOnDate,
  istNow,
  normalizeHourLabel,
  startHour,
} from './turf-schedule.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const round2 = (n) => Math.round(n * 100) / 100;
const actorRole = (identity) => (identity.isAdmin ? 'admin' : 'owner');

/**
 * The hours a turf's day grid lists: its own `openHour` / `closeHour` (set by the owner), else
 * TURF_SCHEDULE_START_HOUR / TURF_SCHEDULE_END_HOUR. Hours booked outside them still show.
 */
export function operatingHours(turf) {
  const { scheduleStartHour, scheduleEndHour } = config.turfOps;
  const open = Number.isInteger(turf?.openHour) ? turf.openHour : scheduleStartHour;
  const close = Number.isInteger(turf?.closeHour) ? turf.closeHour : scheduleEndHour;
  return close > open
    ? { open, close, source: Number.isInteger(turf?.openHour) ? 'turf' : 'default' }
    : { open: scheduleStartHour, close: scheduleEndHour, source: 'default' };
}

/** The turf, if the caller may manage it (another owner's turf reads as missing). */
async function manageableTurf(identity, turfId, { tx } = {}) {
  const turf = await turfsRepository.findById(turfId, { tx });
  if (!turf || (!identity.isAdmin && turf.ownerId !== identity.uid)) {
    throw new NotFoundError('Turf not found');
  }
  return turf;
}

/** 400 for a past date or one beyond the booking window. */
function checkDate(date, now) {
  const today = istNow(now).date;
  if (date < today) throw new BadRequestError('This date has passed');
  const last = new Date(Date.parse(`${today}T00:00:00Z`) + config.turfBookings.windowDays * DAY_MS)
    .toISOString()
    .slice(0, 10);
  if (date > last) {
    throw new BadRequestError(`Dates can be at most ${config.turfBookings.windowDays} days ahead`);
  }
}

/** The labels in the web app's spelling, without duplicates; 400 for anything else. */
function hourLabels(timeSlots) {
  const labels = timeSlots.map((label) => {
    const normalized = normalizeHourLabel(label);
    if (!normalized) throw new BadRequestError(`Not a one-hour slot: "${label}"`);
    return normalized;
  });
  return [...new Set(labels)].sort((a, b) => startHour(a) - startHour(b));
}

/** 400 when one of the hours has already ended. */
function checkNotEnded(date, labels, now) {
  const ended = labels.filter((label) => hourEnded(date, label, now));
  if (ended.length)
    throw new BadRequestError(`These slots have already ended: ${ended.join(', ')}`);
}

/** What the owner / admin sees of the entry that takes an hour. */
function entryView(entry, state) {
  if (!entry) return null;
  const details = entry.userDetails ?? {};
  if (state === HOUR_STATE.DISABLED) {
    return {
      reason: entry.raw?.blockReason ?? null,
      by: entry.blockedBy ?? null,
      source: entry.source ?? null,
    };
  }
  return {
    source: entry.status === BOOKING_STATUS.BOOKED_OFFLINE ? 'offline' : 'online',
    status: entry.status,
    customerName: entry.customerName || details.name || null,
    customerPhone: entry.customerPhone || details.phone || null,
    paymentStatus:
      state === HOUR_STATE.HELD
        ? 'awaiting_payment'
        : entry.paymentStatus === 'pay_at_venue'
          ? 'due'
          : 'paid',
    paymentMethod: entry.paymentMethod ?? null,
    amount: entry.price ?? null,
    holdExpiresAt: entry.holdExpiresAt ? entry.holdExpiresAt.toISOString() : null,
    reference:
      entry.raw?.orderId || entry.raw?.offlineBookingId || entry.raw?.turfBookingId || null,
  };
}

/**
 * Every hour that is not free on `date`, split by why. @returns {{ conflicts, states }}
 */
async function readHours(turfId, date, labels, tx, now) {
  const bookings = await bookingsRepository.listByTurf(turfId, { tx });
  const states = hourStates(bookings, date, labels, now);
  return { bookings, states };
}

function conflictError(message, conflicts) {
  return new ConflictError(message, {
    unavailableSlots: conflicts.map(([timeSlot, { state }]) => ({ timeSlot, status: state })),
  });
}

/** Turf and actor fields of a notification (role-notifications.js). */
const turfContext = (turf, identity) => ({
  turfId: turf.id,
  turfName: turf.name ?? 'your turf',
  ownerId: turf.ownerId ?? null,
  actorRole: actorRole(identity),
  actorUid: identity.uid,
});

function customerFromUser(user) {
  return {
    userUid: user.id,
    name: user.name ?? null,
    phone: user.phone ?? null,
    email: user.email ?? null,
  };
}

export const turfOpsService = {
  /** The day grid: each hour available, booked, held (unpaid checkout) or disabled. */
  async schedule(identity, turfId, { date }, now = new Date()) {
    const turf = await manageableTurf(identity, turfId);
    const { open, close } = operatingHours(turf);
    const bookings = await bookingsRepository.listByTurf(turfId);
    const grid = gridLabels(open, close);
    const labels = [...grid, ...extraLabels(bookings, date, grid, now)].sort(
      (a, b) => startHour(a) - startHour(b),
    );
    const states = hourStates(bookings, date, labels, now);
    const price = turf.price ?? null;
    const slots = labels.map((timeSlot) => {
      const { state, entry } = states.get(timeSlot);
      const past = hourEnded(date, timeSlot, now);
      return {
        timeSlot,
        price,
        status: state,
        past,
        canBook: !past && state === HOUR_STATE.AVAILABLE,
        canDisable: !past && state === HOUR_STATE.AVAILABLE,
        canEnable: state === HOUR_STATE.DISABLED,
        [state === HOUR_STATE.DISABLED ? 'block' : 'booking']: entryView(entry, state),
      };
    });
    const count = (state) => slots.filter((s) => s.status === state).length;
    return {
      turf: {
        id: turf.id,
        name: turf.name ?? null,
        price,
        active: turf.active !== false,
        hours: { open, close },
      },
      date,
      slots,
      counts: {
        available: slots.filter((s) => s.canBook).length,
        booked: count(HOUR_STATE.BOOKED),
        held: count(HOUR_STATE.HELD),
        disabled: count(HOUR_STATE.DISABLED),
      },
    };
  },

  /**
   * Closes hours on a date (maintenance, unavailability). Free hours only: a booked or held
   * hour answers 409 and nothing changes. Hours already disabled are left as they are.
   */
  async disable(identity, turfId, { date, timeSlots, reason }, now = new Date(), log = undefined) {
    const turf = await manageableTurf(identity, turfId);
    checkDate(date, now);
    const labels = hourLabels(timeSlots);
    checkNotEnded(date, labels, now);
    const { daySlot, monthSlot } = toSlotDate(date);
    const role = actorRole(identity);
    const result = await runTransaction(async (tx) => {
      const { states } = await readHours(turfId, date, labels, tx, now);
      const taken = [...states].filter(([, s]) =>
        [HOUR_STATE.BOOKED, HOUR_STATE.HELD].includes(s.state),
      );
      if (taken.length) throw conflictError('Booked slots cannot be disabled', taken);
      const toBlock = labels.filter((l) => states.get(l).state === HOUR_STATE.AVAILABLE);
      const blockId = randomUUID();
      await bookingsRepository.append(
        turfId,
        toBlock.map((timeSlot) => ({
          turfId,
          timeSlot,
          daySlot,
          monthSlot,
          userUid: `${role}_${identity.uid}`,
          status: BOOKING_STATUS.BLOCKED,
          price: 0,
          commission: 0,
          payout: 0,
          paid: PAYOUT_STATUS.NOT_PAID,
          transactionId: `block_${blockId}`,
          bookingDate: Timestamp.fromDate(now),
          source: 'manual_block',
          blockedBy: role,
          blockedByUid: identity.uid,
          blockedVia: role === 'admin' ? 'admin_panel' : 'partner_app',
          blockReason: reason ?? null,
        })),
        { tx },
      );
      return {
        date,
        disabled: toBlock,
        alreadyDisabled: labels.filter((l) => !toBlock.includes(l)),
      };
    });
    void roleNotifications.slotsChanged(
      'disabled',
      { ...turfContext(turf, identity), date, timeSlots: result.disabled, reason: reason ?? null },
      log,
    );
    return result;
  },

  /**
   * Opens disabled hours again. Only manual blocks are removed: a booked or held hour answers
   * 409 (a booking is never re-opened here) and nothing changes.
   */
  async enable(identity, turfId, { date, timeSlots }, now = new Date(), log = undefined) {
    const turf = await manageableTurf(identity, turfId);
    const labels = hourLabels(timeSlots);
    const result = await runTransaction(async (tx) => {
      const { states } = await readHours(turfId, date, labels, tx, now);
      const taken = [...states].filter(([, s]) =>
        [HOUR_STATE.BOOKED, HOUR_STATE.HELD].includes(s.state),
      );
      if (taken.length) throw conflictError('Booked slots cannot be enabled', taken);
      const toOpen = labels.filter((l) => states.get(l).state === HOUR_STATE.DISABLED);
      if (toOpen.length) {
        await bookingsRepository.replace(
          turfId,
          (stored) =>
            stored.filter((raw) => {
              const b = normalizeBooking(raw, turfId);
              return !(
                isManualBlock(b) &&
                isOnDate(b, date) &&
                toOpen.includes(normalizeHourLabel(b.timeSlot))
              );
            }),
          { tx },
        );
      }
      return { date, enabled: toOpen, alreadyOpen: labels.filter((l) => !toOpen.includes(l)) };
    });
    void roleNotifications.slotsChanged(
      'enabled',
      { ...turfContext(turf, identity), date, timeSlots: result.enabled },
      log,
    );
    return result;
  },

  /**
   * An offline booking (walk-in, phone call) the owner / admin makes after taking the
   * payment, or to be paid at the venue. Free hours only (409 otherwise), taken at once and
   * counted in revenue.
   */
  async createOfflineBooking(identity, turfId, input, now = new Date(), log = undefined) {
    const turf = await manageableTurf(identity, turfId);
    const { date, customer, payment, notes } = input;
    checkDate(date, now);
    const labels = hourLabels(input.timeSlots);
    checkNotEnded(date, labels, now);

    let person;
    if (customer.type === 'registered') {
      const user = await usersRepository.findById(customer.userUid);
      if (!user) throw new NotFoundError('User not found');
      person = customerFromUser(user);
    } else {
      const phone = toIndianMobileE164(customer.phone);
      if (!phone) throw new BadRequestError('Enter a valid 10-digit Indian mobile number');
      person = { userUid: null, name: customer.name, phone, email: customer.email ?? null };
    }

    const amount = round2(payment.amount ?? (turf.price ?? 0) * labels.length);
    if (amount < 0) throw new BadRequestError('Amount cannot be negative');
    const paid = payment.status === 'paid';
    const role = actorRole(identity);
    const perSlot = round2(Math.floor((amount / labels.length) * 100) / 100);
    const prices = labels.map((_, i) =>
      i === labels.length - 1 ? round2(amount - perSlot * (labels.length - 1)) : perSlot,
    );
    const { daySlot, monthSlot } = toSlotDate(date);
    const bookingId = `off_${randomUUID().replace(/-/g, '').slice(0, 20)}`;

    await runTransaction(async (tx) => {
      const { states } = await readHours(turfId, date, labels, tx, now);
      const taken = [...states].filter(([, s]) => s.state !== HOUR_STATE.AVAILABLE);
      if (taken.length) throw conflictError('These slots are not available', taken);
      await bookingsRepository.append(
        turfId,
        labels.map((timeSlot, i) => ({
          turfId,
          timeSlot,
          daySlot,
          monthSlot,
          userUid: person.userUid ?? 'offline',
          status: BOOKING_STATUS.BOOKED_OFFLINE,
          price: prices[i],
          commission: 0,
          payout: prices[i],
          paid: role === 'owner' ? PAYOUT_STATUS.COLLECTED_BY_OWNER : PAYOUT_STATUS.NOT_PAID,
          paymentStatus: paid ? 'paid' : 'pay_at_venue',
          paymentMethod: paid ? payment.method : null,
          transactionId: `offline_${bookingId}`,
          offlineBookingId: bookingId,
          customerName: person.name,
          customerPhone: person.phone,
          customerEmail: person.email,
          userDetails: { name: person.name, phone: person.phone, email: person.email },
          notes: notes ?? null,
          source: 'offline',
          bookedBy: identity.uid,
          bookedByRole: role,
          collectedBy: paid ? role : null,
          bookingDate: Timestamp.fromDate(now),
        })),
        { tx },
      );
    });

    void roleNotifications.offlineBookingCreated(
      {
        ...turfContext(turf, identity),
        bookingId,
        date,
        timeSlots: labels,
        amount,
        paymentStatus: paid ? 'paid' : 'pay_at_venue',
        customerName: person.name,
        customerUid: person.userUid,
      },
      log,
    );

    return {
      booking: {
        id: bookingId,
        turfId,
        turfName: turf.name ?? null,
        date,
        timeSlots: labels,
        slotCount: labels.length,
        source: 'offline',
        status: BOOKING_STATUS.BOOKED_OFFLINE,
        customer: { ...person, type: customer.type },
        payment: {
          status: paid ? 'paid' : 'due',
          method: paid ? payment.method : null,
          amount,
          collectedBy: paid ? role : null,
        },
        notes: notes ?? null,
        bookedBy: role,
      },
    };
  },

  /**
   * Bookings (online and offline) and revenue. An owner sees their own turfs; an admin every
   * turf, optionally one owner's.
   */
  async listBookings(identity, query, now = new Date()) {
    const turfs = identity.isAdmin
      ? query.ownerId
        ? await turfsRepository.listByOwner(query.ownerId)
        : await turfsRepository.list()
      : await turfsRepository.listByOwner(identity.uid);
    if (query.turfId && !turfs.some((t) => t.id === query.turfId)) {
      throw new NotFoundError('Turf not found');
    }
    const byId = new Map(turfs.map((t) => [t.id, t]));
    const entries = turfs.length
      ? await bookingsRepository.listAll({ turfIds: [...byId.keys()] })
      : [];
    const rows = sortLedger(
      filterLedger(toLedger(entries, byId, now), {
        ...query,
        ownerId: identity.isAdmin ? query.ownerId : undefined,
      }),
    );
    const { limit, offset } = query;
    return {
      summary: summarize(rows),
      bookings: rows.slice(offset, offset + limit),
      page: { offset, limit, total: rows.length },
    };
  },

  /**
   * A registered customer by exact mobile number (for an offline booking), or null. Owners get
   * the uid and name only; admins (who can list users anyway) also the email.
   */
  async lookupCustomer(identity, phone) {
    const e164 = toIndianMobileE164(phone);
    if (!e164) throw new BadRequestError('Enter a valid 10-digit Indian mobile number');
    const user = await usersRepository.findByPhone(e164);
    if (!user) return { customer: null };
    const found = customerFromUser(user);
    return { customer: { ...found, phone: e164, email: identity.isAdmin ? found.email : null } };
  },
};
