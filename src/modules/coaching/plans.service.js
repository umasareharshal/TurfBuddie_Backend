/**
 * Coaching plans (chunk 3a): what a coach sells.
 *
 *   group       a batch at one of the coach's venues on fixed days and time, with a capacity
 *   one_to_one  at a venue or @Home; each student picks their own weekly slots inside the
 *               coach's weekly hours when buying
 *
 * Each plan has a price per length (1, 3, 6 or 12 months; a cheaper long plan is the discount)
 * and `sessionsPerWeek`. Coaches (or admins) create and edit plans. Days, times, format and
 * place can't change while students hold the plan (create a new plan instead).
 *
 * The coach's week (group batches + one-to-one slots) is shared with trials: plan changes and
 * enrollments run under the same per-coach lock as trials.
 */
import { config } from '#src/config/index.js';
import { runTransaction } from '#src/core/db/transaction.js';
import { BadRequestError, ConflictError, NotFoundError } from '#src/core/errors/index.js';

import { coachesRepository } from './coaches.repository.js';
import { COACH_STATUS, WEEKDAYS } from './coaching.model.js';
import { ENROLLMENT_STATUS, PLAN_FORMAT, PLAN_MONTHS } from './plan.model.js';
import { customerPrice, priceBreakdown } from './plan-pricing.js';
import { clashWith, freeWeeklySlots, slotsProblem, trialOnSlot } from './plan-schedule.js';
import { plansRepository } from './plans.repository.js';
import { TRIAL_STATUS } from './trial.model.js';
import { SESSION_KIND, SESSION_STATUS } from './session.model.js';
import { sessionsRepository } from './sessions.repository.js';
import { addMinutes, formatIst, fromIst } from './trial-time.js';
import { trialsRepository } from './trials.repository.js';
import { pickVenue } from './venue-picker.js';

// ---------------------------------------------------------------------------------------------
// The coach's week
// ---------------------------------------------------------------------------------------------

/** Whether an enrollment takes its seat or slots now. */
export const holdsPlace = (e, now) =>
  e.status === ENROLLMENT_STATUS.ACTIVE ||
  (e.status === ENROLLMENT_STATUS.AWAITING_PAYMENT &&
    Boolean(e.holdExpiresAt) &&
    e.holdExpiresAt > now);

/**
 * The coach's weekly commitments: group batches (active plans, or plans that still have
 * students) and one-to-one students' slots.
 * @returns {import('./plan-schedule.js').Commitment[]}
 */
export function commitmentsOf(plans, enrollments, now, { exceptPlanId, exceptEnrollmentId } = {}) {
  const out = [];
  for (const plan of plans) {
    if (plan.format !== PLAN_FORMAT.GROUP || plan.id === exceptPlanId) continue;
    const inUse =
      plan.active || enrollments.some((e) => e.planId === plan.id && holdsPlace(e, now));
    if (!inUse) continue;
    for (const s of plan.schedule) {
      out.push({
        ...s,
        minutes: plan.sessionMinutes,
        until: null,
        label: `the batch "${plan.name}"`,
      });
    }
  }
  for (const e of enrollments) {
    if (e.format !== PLAN_FORMAT.ONE_TO_ONE || e.id === exceptEnrollmentId || !holdsPlace(e, now))
      continue;
    for (const s of e.schedule) {
      out.push({
        ...s,
        minutes: e.sessionMinutes,
        until: e.status === ENROLLMENT_STATUS.ACTIVE ? e.endDate : null,
        label: `a one-to-one session with ${e.studentName}`,
      });
    }
  }
  return out;
}

/** Trials that still hold a future time (they keep weekly slots off their day and time). */
export const upcomingTrials = (trials, now) =>
  trials
    .filter(
      (t) =>
        [TRIAL_STATUS.CONFIRMED, TRIAL_STATUS.PROPOSED, TRIAL_STATUS.AWAITING_PAYMENT].includes(
          t.status,
        ) && addMinutes(t.proposedStart ?? t.start, t.durationMinutes) > now,
    )
    .map((t) => ({ start: t.proposedStart ?? t.start, durationMinutes: t.durationMinutes }));

/** Make-up sessions still planned in the future (one-off times, like trials). */
export const upcomingMakeups = (sessions, now) =>
  sessions
    .filter(
      (s) =>
        s.kind === SESSION_KIND.MAKEUP &&
        s.status === SESSION_STATUS.SCHEDULED &&
        addMinutes(fromIst(s.date, s.start), s.minutes) > now,
    )
    .map((s) => ({ start: fromIst(s.date, s.start), durationMinutes: s.minutes }));

/** Booked trials and planned make-ups: one-off times that keep weekly slots off them. */
export const oneOffTimes = (week, now) => [
  ...upcomingTrials(week.trials, now),
  ...upcomingMakeups(week.sessions, now),
];

/** Reads everything that decides the coach's week (inside a transaction when `tx` is given). */
export async function readCoachWeek(coachId, { tx } = {}) {
  const [plans, enrollments, trials, sessions] = await Promise.all([
    plansRepository.listPlansByCoach(coachId, { tx }),
    plansRepository.listEnrollmentsByCoach(coachId, { tx }),
    trialsRepository.listByCoach(coachId, { tx }),
    sessionsRepository.listByCoach(coachId, { tx }),
  ]);
  return { plans, enrollments, trials, sessions };
}

export const seatsTaken = (plan, enrollments, now, exceptEnrollmentId) =>
  enrollments.filter(
    (e) => e.planId === plan.id && e.id !== exceptEnrollmentId && holdsPlace(e, now),
  ).length;

/**
 * Throws when a weekly slot clashes with the coach's week or a one-off time (booked trial or
 * planned make-up). @param oneOffs from `oneOffTimes(week, now)`
 */
export function assertSlotFree(slot, minutes, commitments, oneOffs) {
  const clash = clashWith(slot, minutes, commitments);
  if (clash) {
    throw new ConflictError(
      `${slot.day} ${slot.start} clashes with ${clash.label} (${clash.day} ${clash.start}).`,
    );
  }
  const oneOff = trialOnSlot(slot, minutes, oneOffs);
  if (oneOff) {
    throw new ConflictError(
      `${slot.day} ${slot.start} clashes with a booked trial or make-up session on ${formatIst(oneOff.start)}.`,
    );
  }
}

// ---------------------------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------------------------

const feeRate = () => config.payments.coachingPlatformFeeRate;
const purchaseInApp = () => config.payments.coachingPlanPurchase === 'app';

function baseView(plan) {
  return {
    id: plan.id,
    coachId: plan.coachId,
    name: plan.name,
    description: plan.description ?? '',
    sportId: plan.sportId,
    format: plan.format,
    mode: plan.mode,
    venue: plan.venue ? { ...plan.venue } : null,
    sessionsPerWeek: plan.sessionsPerWeek,
    sessionMinutes: plan.sessionMinutes,
    schedule: plan.format === PLAN_FORMAT.GROUP ? plan.schedule : [],
    capacity: plan.format === PLAN_FORMAT.GROUP ? plan.capacity : 1,
  };
}

export const planViews = {
  /**
   * For customers: prices, seats left. Sold in the app: prices include the platform fee.
   * Sold by the coach (COACHING_PLAN_PURCHASE=coach): the coach's own price, no fee.
   */
  public(plan, { taken, sellable }) {
    const seatsLeft = plan.format === PLAN_FORMAT.GROUP ? Math.max(0, plan.capacity - taken) : null;
    const inApp = purchaseInApp();
    return {
      ...baseView(plan),
      seatsLeft,
      available: (inApp ? sellable : true) && plan.active && (seatsLeft === null || seatsLeft > 0),
      prices: plan.prices.map((o) =>
        customerPrice(
          priceBreakdown({
            price: o.price,
            months: o.months,
            commissionPerMonth: 0,
            feeRate: inApp ? feeRate() : 0,
          }),
        ),
      ),
    };
  },

  /** For the coach and admins: what the coach receives per length too. */
  manage(plan, { taken, commission }) {
    return {
      ...baseView(plan),
      active: plan.active,
      students: taken,
      seatsLeft: plan.format === PLAN_FORMAT.GROUP ? Math.max(0, plan.capacity - taken) : null,
      prices: plan.prices.map((o) => {
        const b = priceBreakdown({
          price: o.price,
          months: o.months,
          commissionPerMonth: commission ?? 0,
          feeRate: feeRate(),
        });
        return {
          ...customerPrice(b),
          commission: commission === null ? null : b.commission,
          coachReceives: commission === null ? null : b.coachShare,
        };
      }),
      createdAt: plan.createdAt?.toISOString() ?? null,
      updatedAt: plan.updatedAt?.toISOString() ?? null,
    };
  },
};

// ---------------------------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------------------------

const LOCKED_FIELDS = [
  'format',
  'mode',
  'venueKey',
  'sessionsPerWeek',
  'sessionMinutes',
  'schedule',
];

/** The plan document from a create body (or a merged update), checked against the coach. */
async function toPlanData(coach, input, { commission }) {
  if (!coach.sportIds.includes(input.sportId)) {
    throw new BadRequestError(`Pick one of the coach's sports: ${coach.sportIds.join(', ')}.`);
  }
  if (!coach.modes.includes(input.mode)) {
    throw new BadRequestError(
      input.mode === 'home'
        ? 'This coach does not offer @Home coaching.'
        : 'This coach only coaches @Home.',
    );
  }
  const group = input.format === PLAN_FORMAT.GROUP;
  if (group && input.mode !== 'venue')
    throw new BadRequestError('Group batches are held at a venue (mode: venue).');
  let venue = null;
  if (input.mode === 'venue') {
    if (!input.venueKey) throw new BadRequestError('Pick the venue (venueKey).');
    venue = await pickVenue(coach, input.venueKey);
  }
  const schedule = group
    ? [...(input.schedule ?? [])].sort((a, b) => WEEKDAYS.indexOf(a.day) - WEEKDAYS.indexOf(b.day))
    : [];
  if (group) {
    if (schedule.length !== input.sessionsPerWeek) {
      throw new BadRequestError(
        `A batch with ${input.sessionsPerWeek} sessions a week needs ${input.sessionsPerWeek} days in schedule.`,
      );
    }
    const problem = slotsProblem(schedule, input.sessionMinutes);
    if (problem) throw new BadRequestError(problem);
    if (!input.capacity) throw new BadRequestError('Set the batch capacity (maximum students).');
  }
  const months = input.prices.map((p) => p.months);
  if (new Set(months).size !== months.length)
    throw new BadRequestError('Each plan length can have one price.');
  if (months.some((m) => !PLAN_MONTHS.includes(m))) {
    throw new BadRequestError(`Plan lengths must be ${PLAN_MONTHS.join(', ')} months.`);
  }
  if (commission !== null) {
    const bad = input.prices.filter((p) => p.price - commission * p.months < 1);
    if (bad.length) {
      throw new BadRequestError(
        `The price must be more than TurfBuddie's commission (₹${commission} per month): ${bad.map((p) => `${p.months} month${p.months > 1 ? 's' : ''}`).join(', ')}.`,
      );
    }
  }
  return {
    name: input.name,
    description: input.description ?? '',
    sportId: input.sportId,
    format: input.format,
    mode: input.mode,
    venue,
    sessionsPerWeek: input.sessionsPerWeek,
    sessionMinutes: input.sessionMinutes,
    schedule,
    capacity: group ? input.capacity : 1,
    prices: [...input.prices]
      .sort((a, b) => a.months - b.months)
      .map((p) => ({ months: p.months, price: p.price })),
    active: input.active ?? true,
  };
}

const toInput = (plan) => ({
  name: plan.name,
  description: plan.description,
  sportId: plan.sportId,
  format: plan.format,
  mode: plan.mode,
  venueKey: plan.venue?.key,
  sessionsPerWeek: plan.sessionsPerWeek,
  sessionMinutes: plan.sessionMinutes,
  schedule: plan.schedule,
  capacity: plan.capacity,
  prices: plan.prices,
  active: plan.active,
});

const sameSchedule = (a, b) => JSON.stringify(a ?? []) === JSON.stringify(b ?? []);

async function commissionOf(coachId) {
  return (await plansRepository.findFinance(coachId))?.commissionPerStudentMonth ?? null;
}

async function coachByUid(uid) {
  const coach = await coachesRepository.findByUid(uid);
  if (!coach) throw new NotFoundError('No coach profile for this account');
  return coach;
}

async function coachById(coachId) {
  const coach = await coachesRepository.findById(coachId);
  if (!coach) throw new NotFoundError('Coach not found');
  return coach;
}

// ---------------------------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------------------------

async function listManaged(coach, now) {
  const [{ plans, enrollments }, commission] = await Promise.all([
    readCoachWeek(coach.id),
    commissionOf(coach.id),
  ]);
  return {
    commissionPerStudentMonth: commission,
    plans: plans.map((p) =>
      planViews.manage(p, { taken: seatsTaken(p, enrollments, now), commission }),
    ),
  };
}

async function createPlan(coach, body, actorUid, now) {
  const commission = await commissionOf(coach.id);
  const data = await toPlanData(coach, body, { commission });
  const planId = plansRepository.newPlanId();
  await runTransaction(async (tx) => {
    await trialsRepository.readCoachLock(coach.id, tx);
    const week = await readCoachWeek(coach.id, { tx });
    const { plans, enrollments } = week;
    if (data.format === PLAN_FORMAT.GROUP && data.active) {
      const commitments = commitmentsOf(plans, enrollments, now);
      for (const slot of data.schedule)
        assertSlotFree(slot, data.sessionMinutes, commitments, oneOffTimes(week, now));
    }
    await plansRepository.createPlan(
      planId,
      { ...data, coachId: coach.id, createdBy: actorUid },
      { tx },
    );
    trialsRepository.touchCoachLock(coach.id, tx);
  });
  const plan = await plansRepository.findPlan(planId);
  return planViews.manage(plan, { taken: 0, commission });
}

async function updatePlan(coach, planId, patch, now) {
  const commission = await commissionOf(coach.id);
  await runTransaction(async (tx) => {
    await trialsRepository.readCoachLock(coach.id, tx);
    const week = await readCoachWeek(coach.id, { tx });
    const { plans, enrollments } = week;
    const plan = plans.find((p) => p.id === planId);
    if (!plan) throw new NotFoundError('Plan not found');
    const taken = seatsTaken(plan, enrollments, now);
    const current = toInput(plan);
    if (taken > 0) {
      const changed = LOCKED_FIELDS.filter(
        (f) =>
          patch[f] !== undefined &&
          (f === 'schedule' ? !sameSchedule(patch[f], current[f]) : patch[f] !== current[f]),
      );
      if (changed.length) {
        throw new ConflictError(
          `This plan has ${taken} student${taken > 1 ? 's' : ''}, so ${changed.join(', ')} can't change. Create a new plan instead.`,
        );
      }
    }
    const merged = { ...current, ...patch };
    if (merged.format === PLAN_FORMAT.GROUP && merged.capacity < taken) {
      throw new ConflictError(`The batch has ${taken} students; capacity can't be lower.`);
    }
    const data = await toPlanData(coach, merged, { commission: merged.active ? commission : null });
    const scheduleChanged =
      !sameSchedule(data.schedule, plan.schedule) || data.sessionMinutes !== plan.sessionMinutes;
    const reactivated = data.active && !plan.active;
    if (data.format === PLAN_FORMAT.GROUP && data.active && (scheduleChanged || reactivated)) {
      const commitments = commitmentsOf(plans, enrollments, now, { exceptPlanId: plan.id });
      for (const slot of data.schedule)
        assertSlotFree(slot, data.sessionMinutes, commitments, oneOffTimes(week, now));
    }
    await plansRepository.updatePlan(planId, data, { tx });
    trialsRepository.touchCoachLock(coach.id, tx);
  });
  const [plan, enrollments] = await Promise.all([
    plansRepository.findPlan(planId),
    plansRepository.listEnrollmentsByCoach(coach.id),
  ]);
  return planViews.manage(plan, { taken: seatsTaken(plan, enrollments, now), commission });
}

export const plansService = {
  // ---------------------------------------------------------------- coach (own plans)

  async listOwn(uid, now = new Date()) {
    return listManaged(await coachByUid(uid), now);
  },

  async createOwn(uid, body, now = new Date()) {
    const coach = await coachByUid(uid);
    if (coach.status !== COACH_STATUS.APPROVED)
      throw new ConflictError('Your profile is not active.');
    return createPlan(coach, body, uid, now);
  },

  async updateOwn(uid, planId, patch, now = new Date()) {
    return updatePlan(await coachByUid(uid), planId, patch, now);
  },

  // ---------------------------------------------------------------- admin

  async listForCoach(coachId, now = new Date()) {
    return listManaged(await coachById(coachId), now);
  },

  async createForCoach(coachId, body, adminUid, now = new Date()) {
    return createPlan(await coachById(coachId), body, adminUid, now);
  },

  async updateForCoach(coachId, planId, patch, now = new Date()) {
    return updatePlan(await coachById(coachId), planId, patch, now);
  },

  // ---------------------------------------------------------------- public

  /** The coach's active plans, with prices including the platform fee and seats left. */
  async listPublic(coachId, now = new Date()) {
    const coach = await coachesRepository.findById(coachId);
    if (!coach || coach.status !== COACH_STATUS.APPROVED)
      throw new NotFoundError('Coach not found');
    const [{ plans, enrollments }, commission] = await Promise.all([
      readCoachWeek(coachId),
      commissionOf(coachId),
    ]);
    return {
      /** 'app': buy with POST .../enroll. 'coach': show only; the coach sells the plan offline. */
      purchase: purchaseInApp() ? 'app' : 'coach',
      platformFeeRate: purchaseInApp() ? feeRate() : 0,
      plans: plans
        .filter((p) => p.active)
        .map((p) =>
          planViews.public(p, {
            taken: seatsTaken(p, enrollments, now),
            sellable: commission !== null,
          }),
        ),
    };
  },

  /** Free weekly start times for a one-to-one plan, per weekday. */
  async weeklySlots(coachId, planId, now = new Date()) {
    const coach = await coachesRepository.findById(coachId);
    if (!coach || coach.status !== COACH_STATUS.APPROVED)
      throw new NotFoundError('Coach not found');
    const [week, settings] = await Promise.all([
      readCoachWeek(coachId),
      trialsRepository.getSettings(),
    ]);
    const { plans, enrollments } = week;
    const plan = plans.find((p) => p.id === planId && p.active);
    if (!plan) throw new NotFoundError('Plan not found');
    if (plan.format !== PLAN_FORMAT.ONE_TO_ONE) {
      throw new BadRequestError('Group batches have fixed days and times (see the plan schedule).');
    }
    const commitments = commitmentsOf(plans, enrollments, now);
    const trialTimes = oneOffTimes(week, now);
    const days = freeWeeklySlots({
      availability: coach.availability,
      minutes: plan.sessionMinutes,
      commitments,
      stepMinutes: settings.slotStepMinutes,
    })
      .map(({ day, times }) => ({
        day,
        times: times.filter(
          (start) => !trialOnSlot({ day, start }, plan.sessionMinutes, trialTimes),
        ),
      }))
      .filter((d) => d.times.length);
    return {
      planId,
      sessionsPerWeek: plan.sessionsPerWeek,
      sessionMinutes: plan.sessionMinutes,
      days,
    };
  },
};
