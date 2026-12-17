/**
 * The coach's trial slots (trial-slots.js) and weekly working hours: the coach edits their own
 * (/api/coaches/me/...), admins edit any coach's (/api/admin/coaches/:coachId/...).
 *
 * Slot changes run in a transaction that takes the coach's trial lock, like bookings do, so a
 * booking in progress can never slip past a capacity change or a cancelled date.
 */
import { randomUUID } from 'node:crypto';

import { runTransaction } from '#src/core/db/transaction.js';
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from '#src/core/errors/index.js';
import { logger } from '#src/core/logger.js';

import { slotContext, venuesOf } from './coach-views.js';
import { coachesRepository } from './coaches.repository.js';
import { COACH_STATUS, TRIAL_SLOT_LIMIT } from './coaching.model.js';
import {
  holdsPlace,
  occurrenceLabel,
  occurrenceStart,
  ownSlotView,
  runsOn,
  slotProblem,
} from './trial-slots.js';
import { toIst } from './trial-time.js';
import { trialsRepository } from './trials.repository.js';
import { catalogContext, trialsService } from './trials.service.js';

/** The logged-in coach; only approved coaches manage their trials. */
async function ownCoach(uid) {
  const coach = await coachesRepository.findByUid(uid);
  if (!coach) throw new NotFoundError('No coach profile for this account');
  if (coach.status !== COACH_STATUS.APPROVED) {
    throw new ForbiddenError(`Your profile is ${coach.status}.`);
  }
  return coach;
}

async function coachById(coachId) {
  const coach = await coachesRepository.findById(coachId);
  if (!coach) throw new NotFoundError('Coach not found');
  return coach;
}

const findSlot = (coach, slotId) => {
  const slot = coach.trialSlots.find((s) => s.id === slotId);
  if (!slot) throw new NotFoundError('Trial slot not found');
  return slot;
};

/** Refuses a slot that does not fit the coach's profile or overlaps another slot. */
function assertSlot(slot, coach, ctx) {
  const sport = ctx.sports.get(slot.sportId);
  if (coach.sportIds.includes(slot.sportId) && sport?.active === false) {
    throw new BadRequestError(`${sport.name} is not offered right now. Pick another sport.`);
  }
  const venueKeys = venuesOf(coach, ctx).map((v) => v.key);
  const problem = slotProblem(slot, coach, coach.trialSlots, venueKeys);
  if (problem) throw new BadRequestError(problem);
}

/** Most places taken on any future occurrence of the slot (to check a lower capacity). */
function mostBooked(trials, slot, now) {
  const counts = new Map();
  for (const t of trials) {
    if (t.slotId !== slot.id || t.start <= now || !holdsPlace(t, slot.id, t.start, now)) continue;
    const key = t.start.getTime();
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  let most = { count: 0, start: null };
  for (const [at, count] of counts) if (count > most.count) most = { count, start: new Date(at) };
  return most;
}

/**
 * Applies `change(coach, trials)` -> new slots list in a transaction holding the coach's trial
 * lock, so it is serialised with bookings.
 */
async function changeSlots(coachId, change, now) {
  return runTransaction(async (tx) => {
    await trialsRepository.readCoachLock(coachId, tx);
    const coach = await coachesRepository.findById(coachId, { tx });
    if (!coach) throw new NotFoundError('Coach not found');
    const trials = await trialsRepository.listByCoach(coachId, { tx });
    const { slots, result } = await change(coach, trials);
    await coachesRepository.update(coachId, { trialSlots: slots.map(toStored) }, { tx });
    trialsRepository.touchCoachLock(coachId, tx);
    return result;
  }).then(async (result) => ({ result, coach: await coachById(coachId), now }));
}

const toStored = (s) => ({
  id: s.id,
  active: s.active,
  days: s.days,
  start: s.start,
  durationMinutes: s.durationMinutes,
  mode: s.mode,
  venueKey: s.mode === 'venue' ? s.venueKey : null,
  sportId: s.sportId,
  capacity: s.capacity,
  price: s.price,
  ageGroups: s.ageGroups,
  skillLevels: s.skillLevels,
  validFrom: s.validFrom,
  validUntil: s.validUntil,
  note: s.note,
  cancelledDates: s.cancelledDates,
  createdAt: s.createdAt,
  updatedAt: s.updatedAt,
});

function slotsResult(coach, ctx, now) {
  const today = toIst(now).date;
  const view = slotContext(coach, ctx);
  return coach.trialSlots.map((s) => ownSlotView(s, view, today));
}

const service = {
  async list(coach, now = new Date()) {
    return slotsResult(coach, await catalogContext(), now);
  },

  async create(coach, body, now = new Date()) {
    const ctx = await catalogContext();
    const at = now.toISOString();
    const slot = {
      id: `ts_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
      active: true,
      ...body,
      venueKey: body.mode === 'venue' ? (body.venueKey ?? null) : null,
      ageGroups: body.ageGroups ?? coach.ageGroups,
      cancelledDates: [],
      createdAt: at,
      updatedAt: at,
    };
    const { coach: saved, result } = await changeSlots(
      coach.id,
      (fresh) => {
        if (fresh.trialSlots.length >= TRIAL_SLOT_LIMIT) {
          throw new ConflictError(
            `You can have at most ${TRIAL_SLOT_LIMIT} trial slots. Delete unused ones first.`,
          );
        }
        assertSlot(slot, fresh, ctx);
        return { slots: [...fresh.trialSlots, slot], result: slot.id };
      },
      now,
    );
    return {
      slot: slotsResult(saved, ctx, now).find((s) => s.id === result),
      slots: slotsResult(saved, ctx, now),
    };
  },

  /** Changes apply to new bookings only; capacity can't go below what is already booked. */
  async update(coach, slotId, patch, now = new Date()) {
    const ctx = await catalogContext();
    const { coach: saved } = await changeSlots(
      coach.id,
      (fresh, trials) => {
        const current = findSlot(fresh, slotId);
        const next = { ...current, ...patch, updatedAt: now.toISOString() };
        if (next.mode === 'home') next.venueKey = null;
        if (next.mode === 'venue' && !next.venueKey) {
          throw new BadRequestError('Pick one of the venues on your profile (venueKey).');
        }
        assertSlot(next, fresh, ctx);
        const booked = mostBooked(trials, current, now);
        if (next.capacity < booked.count) {
          throw new ConflictError(
            `${booked.count} people are booked on ${occurrenceLabel(current, toIst(booked.start).date)}; ` +
              `capacity can't be lower than that.`,
          );
        }
        return { slots: fresh.trialSlots.map((s) => (s.id === slotId ? next : s)) };
      },
      now,
    );
    return { slot: slotsResult(saved, ctx, now).find((s) => s.id === slotId) };
  },

  /** Retires a slot: no new bookings; booked dates still take place (cancel them explicitly). */
  async remove(coach, slotId, now = new Date()) {
    const ctx = await catalogContext();
    const { coach: saved } = await changeSlots(
      coach.id,
      (fresh) => {
        findSlot(fresh, slotId);
        return {
          slots: fresh.trialSlots.map((s) =>
            s.id === slotId ? { ...s, active: false, updatedAt: now.toISOString() } : s,
          ),
        };
      },
      now,
    );
    return { slot: slotsResult(saved, ctx, now).find((s) => s.id === slotId) };
  },

  /**
   * No trial on this date: the date is closed for booking and every booking on it is cancelled
   * (paid ones refunded in full, automatically) and told on WhatsApp.
   * @param {'coach' | 'admin'} by
   */
  async cancelDate(coach, slotId, { date, reason }, by, log = logger, now = new Date()) {
    const ctx = await catalogContext();
    const today = toIst(now).date;
    const { coach: saved } = await changeSlots(
      coach.id,
      (fresh) => {
        const slot = findSlot(fresh, slotId);
        if (!runsOn({ ...slot, active: true, cancelledDates: [] }, date)) {
          throw new BadRequestError('This trial slot does not run on that date.');
        }
        if (occurrenceStart(slot, date) <= now) {
          throw new BadRequestError('This date has already started or passed.');
        }
        const cancelledDates = [
          ...new Set([...slot.cancelledDates.filter((d) => d >= today), date]),
        ].sort();
        return {
          slots: fresh.trialSlots.map((s) =>
            s.id === slotId ? { ...s, cancelledDates, updatedAt: now.toISOString() } : s,
          ),
        };
      },
      now,
    );
    const slot = findSlot(saved, slotId);
    const cancelled = await trialsService.cancelOccurrence(
      saved,
      slot,
      occurrenceStart(slot, date),
      { reason, by },
      log,
      now,
    );
    return {
      slot: slotsResult(saved, ctx, now).find((s) => s.id === slotId),
      cancelledTrials: cancelled,
    };
  },
};

/** The coach's own slots and hours (/api/coaches/me/...). */
export const ownTrialSlots = {
  list: async (uid) => service.list(await ownCoach(uid)),
  create: async (uid, body) => service.create(await ownCoach(uid), body),
  update: async (uid, slotId, patch) => service.update(await ownCoach(uid), slotId, patch),
  remove: async (uid, slotId) => service.remove(await ownCoach(uid), slotId),
  cancelDate: async (uid, slotId, body, log) =>
    service.cancelDate(await ownCoach(uid), slotId, body, 'coach', log),
  /** Weekly working hours, for one-to-one plan classes. */
  async setAvailability(uid, availability) {
    const coach = await ownCoach(uid);
    await trialsService.setAvailability(coach.id, availability);
    return (await coachById(coach.id)).availability;
  },
};

/** Any coach's slots, for admins (/api/admin/coaches/:coachId/...). */
export const adminTrialSlots = {
  list: async (coachId) => service.list(await coachById(coachId)),
  create: async (coachId, body) => service.create(await coachById(coachId), body),
  update: async (coachId, slotId, patch) => service.update(await coachById(coachId), slotId, patch),
  remove: async (coachId, slotId) => service.remove(await coachById(coachId), slotId),
  cancelDate: async (coachId, slotId, body, log) =>
    service.cancelDate(await coachById(coachId), slotId, body, 'admin', log),
};
