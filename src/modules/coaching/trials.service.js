/**
 * Coaching trials (chunk 2). See trial.model.js for the lifecycle.
 *
 * Rules agreed with the client:
 *   - The coach publishes trial slots (trial-slots.js: days, time, capacity, price, who it is
 *     for). The customer picks a slot on a date: booked at once (free trials) or after payment
 *     (paid trials, Razorpay, the place held while paying). A slot takes `capacity` bookings
 *     per date; the coach can cancel a date (bookings cancelled and refunded in full).
 *   - The coach can't make it -> proposes a new time (the old slot place is released, the new
 *     time is held); the customer accepts it in the app (confirmed at the new time), or
 *     declines / doesn't answer before it -> cancelled, refunded in full automatically through
 *     the refund engine (refundStatus pending -> refunded via the Razorpay webhook; failed or
 *     not paid through the platform -> an admin refunds it online or marks it paid offline).
 *   - The customer may cancel or reschedule until `cancelCutoffHours` before the start; on
 *     cancelling, `customerCancelRefundPercent` of the price is refunded automatically.
 *   - After the start the coach marks the trial completed or no-show (no refund).
 *   - One trial per customer per coach.
 */
import { config } from '#src/config/index.js';
import { runTransaction } from '#src/core/db/transaction.js';
import {
  BadGatewayError,
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from '#src/core/errors/index.js';
import { logger } from '#src/core/logger.js';
import { fromPaise, toPaise } from '#src/modules/payments/money.js';
import {
  PAYMENT_PURPOSE,
  PAYMENT_STATUS,
  REFUND_STATUS as PAYMENT_REFUND_STATUS,
} from '#src/modules/payments/payment.model.js';
import { paymentService } from '#src/modules/payments/payment.service.js';
import { paymentStatusService } from '#src/modules/payments/payment-status.service.js';
import { paymentsRepository } from '#src/modules/payments/payments.repository.js';
import { registerPurpose } from '#src/modules/payments/purposes.js';
import { refundService } from '#src/modules/payments/refund.service.js';
import { turfsRepository } from '#src/modules/turfs/turfs.repository.js';
import { usersRepository } from '#src/modules/users/users.repository.js';

import { slotContext } from './coach-views.js';

import { coachesRepository } from './coaches.repository.js';
import { coachingCatalog } from './coaching-catalog.service.js';
import { COACH_STATUS, slugify } from './coaching.model.js';
import { commitmentIntervals } from './plan-schedule.js';
import { plansRepository } from './plans.repository.js';
import { commitmentsOf, upcomingMakeups } from './plans.service.js';
import { sessionsRepository } from './sessions.repository.js';
import {
  ACTIVE_TRIAL_STATUSES,
  CANCELLED_BY,
  COUNTED_TRIAL_STATUSES,
  REFUND_STATUS,
  TRIAL_STATUS,
} from './trial.model.js';
import {
  splitTrialPrice,
  trialBreakdown,
  trialCommissionFor,
  trialStatement,
} from './trial-ledger.js';
import { trialNotifications } from './trial-notifications.js';
import {
  addMinutes,
  availabilityProblem,
  formatIst,
  fromIst,
  overlaps,
  toIst,
} from './trial-time.js';
import {
  dayOf,
  inOccurrence,
  nextDates,
  occurrenceStart,
  placesTaken,
  runsOn,
  slotView,
  studentProblem,
  trialSummary,
} from './trial-slots.js';
import { trialsRepository } from './trials.repository.js';
import { pickVenue } from './venue-picker.js';

// ---------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------

/** Times a trial blocks on the coach's calendar (none when it no longer holds time). */
export function blockedInterval(trial, now) {
  if (trial.status === TRIAL_STATUS.CONFIRMED) {
    return { start: trial.start, end: addMinutes(trial.start, trial.durationMinutes) };
  }
  if (trial.status === TRIAL_STATUS.PROPOSED && trial.proposedStart) {
    return {
      start: trial.proposedStart,
      end: addMinutes(trial.proposedStart, trial.durationMinutes),
    };
  }
  if (
    trial.status === TRIAL_STATUS.AWAITING_PAYMENT &&
    trial.holdExpiresAt &&
    trial.holdExpiresAt > now
  ) {
    return { start: trial.start, end: addMinutes(trial.start, trial.durationMinutes) };
  }
  return null;
}

/**
 * Times other trials take on the coach's calendar. `occurrence` ({ slotId, start }): the trials
 * booked on that slot occurrence share it (its capacity limits them), so they are left out.
 * A trial with a proposed new time no longer shares its old occurrence (its place there is
 * released): the new time it blocks is checked like any other trial.
 */
const sharesOccurrence = (t, occurrence) =>
  Boolean(occurrence) &&
  t.status !== TRIAL_STATUS.PROPOSED &&
  inOccurrence(t, occurrence.slotId, occurrence.start);

export const busyOf = (trials, now, exceptId, occurrence) =>
  trials
    .filter((t) => t.id !== exceptId && !sharesOccurrence(t, occurrence))
    .map((t) => blockedInterval(t, now))
    .filter(Boolean);

/**
 * Times the coach's plans take (group batches, one-to-one students) as dated intervals over the
 * booking window, so trials stay off them.
 */
async function planBusy(coachId, settings, now, { tx } = {}) {
  const [plans, enrollments, sessions] = await Promise.all([
    plansRepository.listPlansByCoach(coachId, { tx }),
    plansRepository.listEnrollmentsByCoach(coachId, { tx }),
    sessionsRepository.listByCoach(coachId, { tx }),
  ]);
  const makeups = upcomingMakeups(sessions, now).map((m) => ({
    start: m.start,
    end: addMinutes(m.start, m.durationMinutes),
  }));
  return [
    ...commitmentIntervals(
      commitmentsOf(plans, enrollments, now),
      now,
      settings.bookingWindowDays + 1,
    ),
    ...makeups,
  ];
}

/** Whether the customer already used their one trial with this coach. */
function countsTowardsLimit(trial, now) {
  if (!COUNTED_TRIAL_STATUSES.includes(trial.status)) return false;
  if (trial.status === TRIAL_STATUS.AWAITING_PAYMENT) {
    return Boolean(trial.holdExpiresAt && trial.holdExpiresAt > now);
  }
  return true;
}

const cutoffPassed = (trial, settings, now) =>
  now > addMinutes(trial.start, -settings.cancelCutoffHours * 60);

const UNPAID_CANCEL_REASON = 'Cancelled before payment';

/** An unpaid trial whose hold has run out (the job marks it expired later). */
const holdRanOut = (trial, now) =>
  trial.status === TRIAL_STATUS.AWAITING_PAYMENT &&
  Boolean(trial.holdExpiresAt) &&
  trial.holdExpiresAt <= now;

/** The customer's own unpaid trial with this coach whose time is still held (resumable). */
const heldByUser = (trials, uid, now) =>
  trials.find(
    (t) =>
      t.userUid === uid &&
      t.status === TRIAL_STATUS.AWAITING_PAYMENT &&
      t.holdExpiresAt &&
      t.holdExpiresAt > now,
  );

/** The India dates trials can be booked on, from today. */
const bookableDates = (settings, now) => nextDates(toIst(now).date, settings.bookingWindowDays);

/** Refuses a start too soon or beyond the booking window. */
function checkWindow(start, date, settings, now) {
  if (start < addMinutes(now, settings.minLeadMinutes)) {
    throw new BadRequestError(
      `Pick a time at least ${settings.minLeadMinutes / 60} hours from now.`,
    );
  }
  if (!bookableDates(settings, now).includes(date)) {
    throw new BadRequestError(
      `Trials can be booked up to ${settings.bookingWindowDays} days ahead.`,
    );
  }
}

/** Refuses a time the coach is not free at (another trial, a class). */
function checkCoachFree(start, minutes, trials, planTimes, now, { exceptId, occurrence } = {}) {
  const end = addMinutes(start, minutes);
  if (busyOf(trials, now, exceptId, occurrence).some((b) => overlaps(start, end, b.start, b.end))) {
    throw new ConflictError('The coach is busy at this time. Please pick another one.');
  }
  if (planTimes.some((b) => overlaps(start, end, b.start, b.end))) {
    throw new ConflictError('The coach has a class at this time. Please pick another one.');
  }
}

/**
 * Checks a slot occurrence a customer picked: the slot runs that day, the time is in the
 * booking window, a place is left and the coach is free.
 * @returns {Date} its start
 */
function checkOccurrence(slot, date, trials, planTimes, settings, now, exceptId) {
  const start = slot && fromIst(date, slot.start);
  if (!start) throw new BadRequestError('Enter a valid date (YYYY-MM-DD).');
  if (!runsOn(slot, date)) {
    throw new BadRequestError(
      'This trial is not offered on that date. Pick one of the dates shown.',
    );
  }
  checkWindow(start, date, settings, now);
  if (placesTaken(trials, slot.id, start, now, exceptId) >= slot.capacity) {
    throw new ConflictError('This trial is full. Please pick another date or time.');
  }
  checkCoachFree(start, slot.durationMinutes, trials, planTimes, now, {
    exceptId,
    occurrence: { slotId: slot.id, start },
  });
  return start;
}

/** Checks a new time the coach proposes for one trial (any free quarter hour in the window). */
function checkProposedStart({ date, time }, minutes, trials, planTimes, settings, now, exceptId) {
  const start = fromIst(date, time);
  if (!start) throw new BadRequestError('Enter a valid date (YYYY-MM-DD) and time (HH:mm).');
  if (Number(time.slice(3)) % 15 !== 0) {
    throw new BadRequestError('Pick a start time on the quarter hour (e.g. 07:00, 07:15).');
  }
  checkWindow(start, date, settings, now);
  checkCoachFree(start, minutes, trials, planTimes, now, { exceptId });
  return start;
}

/** An active slot of the coach. */
function activeSlot(coach, slotId) {
  const slot = coach.trialSlots.find((s) => s.id === slotId && s.active);
  if (!slot) throw new NotFoundError('Trial slot not found. Please refresh the times.');
  return slot;
}

/** Sports and active turfs, for slot views. */
export async function catalogContext() {
  const [sports, turfs] = await Promise.all([
    coachingCatalog.sportsById(),
    turfsRepository.list({ activeOnly: true }),
  ]);
  return { sports, turfs: new Map(turfs.map((t) => [t.id, t])) };
}

async function getTrialSettings() {
  return trialsRepository.getSettings();
}

async function approvedCoach(coachId) {
  const coach = await coachesRepository.findById(coachId);
  if (!coach || coach.status !== COACH_STATUS.APPROVED) throw new NotFoundError('Coach not found');
  return coach;
}

/** The trial, only when it belongs to this customer (others get 404, not 403). */
async function ownTrial(uid, trialId) {
  const trial = await trialsRepository.findById(trialId);
  if (!trial || trial.userUid !== uid) throw new NotFoundError('Trial not found');
  return trial;
}

async function coachOf(uid) {
  const coach = await coachesRepository.findByUid(uid);
  if (!coach) throw new NotFoundError('No coach profile for this account');
  return coach;
}

async function coachTrial(uid, trialId) {
  const coach = await coachOf(uid);
  const trial = await trialsRepository.findById(trialId);
  if (!trial || trial.coachId !== coach.id) throw new NotFoundError('Trial not found');
  return { coach, trial };
}

const iso = (d) => (d ? d.toISOString() : null);
const when = (d) => (d ? { ...toIst(d), at: d.toISOString() } : null);

/** What every audience sees; `extra` adds audience-specific fields. */
function baseView(t, settings, now) {
  const active = [TRIAL_STATUS.CONFIRMED].includes(t.status);
  const beforeCutoff = t.start && !cutoffPassed(t, settings, now);
  // A hold that ran out reads as expired at once, without waiting for the job.
  const status = holdRanOut(t, now) ? TRIAL_STATUS.EXPIRED : t.status;
  return {
    id: t.id,
    coach: { id: t.coachId, name: t.coachName },
    slotId: t.slotId ?? null,
    sportId: t.sportId ?? null,
    status,
    start: when(t.start),
    durationMinutes: t.durationMinutes,
    mode: t.mode,
    venue: t.venue ? { ...t.venue } : null,
    homeArea: t.homeArea ?? null,
    homeAddress: t.homeAddress ?? null,
    student: {
      forWhom: t.forWhom,
      name: t.studentName,
      age: t.studentAge,
      skillLevel: t.skillLevel,
    },
    price: t.price ?? 0,
    proposal:
      t.status === TRIAL_STATUS.PROPOSED
        ? { start: when(t.proposedStart), reason: t.proposalReason ?? null }
        : null,
    cancelledBy: t.cancelledBy ?? null,
    cancelReason: t.cancelReason ?? null,
    refund: { status: t.refundStatus ?? REFUND_STATUS.NONE, amount: t.refundAmount ?? null },
    // What the customer may do now (the API checks again).
    canCancel:
      status === TRIAL_STATUS.AWAITING_PAYMENT ||
      t.status === TRIAL_STATUS.PROPOSED ||
      (active && beforeCutoff),
    canReschedule: active && beforeCutoff,
    createdAt: iso(t.createdAt),
  };
}

export const trialViews = {
  customer: (t, settings, now = new Date()) => ({
    ...baseView(t, settings, now),
    completedAt: iso(t.completedAt),
    // A completed trial: show the coach's plans (GET /api/coaches/:coachId/plans).
    showCoachPlans: t.status === TRIAL_STATUS.COMPLETED,
    payment: t.price > 0 ? { orderId: t.orderId ?? null, paid: Boolean(t.paymentId) } : null,
    holdExpiresAt:
      t.status === TRIAL_STATUS.AWAITING_PAYMENT && !holdRanOut(t, now)
        ? iso(t.holdExpiresAt)
        : null,
  }),
  coach: (t, settings, now = new Date()) => {
    const { canCancel: _c, canReschedule: _r, refund: _f, ...view } = baseView(t, settings, now);
    const upcoming = t.status === TRIAL_STATUS.CONFIRMED && t.start > now;
    return {
      ...view,
      customer: { name: t.customerName, phone: t.customerPhone ?? null },
      completedAt: iso(t.completedAt),
      completedBy: t.completedBy ?? null,
      // Paid trial: what TurfBuddie keeps and what the coach is owed (before any refund).
      earning:
        t.price > 0
          ? {
              commissionPercent: t.commissionPercent ?? null,
              commission: t.commission ?? t.price,
              coachShare: t.coachShare ?? 0,
            }
          : null,
      // What the coach may do now (the API checks again).
      canPropose: upcoming || t.status === TRIAL_STATUS.PROPOSED,
      canCancel: upcoming || t.status === TRIAL_STATUS.PROPOSED,
      canMarkOutcome: t.status === TRIAL_STATUS.CONFIRMED && t.start <= now,
    };
  },
  admin: (t, settings, now = new Date()) => ({
    ...baseView(t, settings, now),
    userUid: t.userUid,
    customer: { name: t.customerName, phone: t.customerPhone ?? null },
    payment: {
      orderId: t.orderId ?? null,
      paymentId: t.paymentId ?? null,
      paidAt: iso(t.paidAt),
    },
    earning: {
      commissionPercent: t.commissionPercent ?? null,
      commission: t.price > 0 ? (t.commission ?? t.price) : 0,
      coachShare: t.price > 0 ? (t.coachShare ?? 0) : 0,
    },
    refund: {
      status: t.refundStatus ?? REFUND_STATUS.NONE,
      amount: t.refundAmount ?? null,
      refundId: t.refundId ?? null,
      refundedAt: iso(t.refundedAt),
      refundedBy: t.refundedBy ?? null,
    },
    cancelledAt: iso(t.cancelledAt),
    completedAt: iso(t.completedAt),
    reminderSentAt: iso(t.reminderSentAt),
    updatedAt: iso(t.updatedAt),
  }),
};

/** The trial's refund fields for a payments-platform refund record. */
function trialRefundFields(refund, by = 'system', now = new Date()) {
  const accepted = [PAYMENT_REFUND_STATUS.INITIATED, PAYMENT_REFUND_STATUS.PROCESSED].includes(
    refund.status,
  );
  const status = accepted
    ? REFUND_STATUS.REFUNDED
    : refund.status === PAYMENT_REFUND_STATUS.FAILED
      ? REFUND_STATUS.FAILED
      : REFUND_STATUS.PENDING;
  return {
    refundStatus: status,
    refundAmount: Math.round(fromPaise(refund.amountPaise)),
    refundId: refund.gatewayRefundId ?? refund.refundId,
    refundedAt: accepted ? now : null,
    refundedBy: accepted ? by : null,
  };
}

/**
 * Refunds `rupees` of a paid trial through the refund engine (retried until the gateway
 * accepts it). A trial without a payments record cannot be refunded online: the refund is
 * marked failed for an admin to settle offline.
 * @returns {Promise<object>} trial refund fields
 */
async function refundRupees(trial, rupees, reason, log, by = 'system') {
  const payment = await paymentsRepository.findById(trial.id);
  if (!payment) {
    log.error({ trialId: trial.id }, 'Paid trial has no payment record: refund it by hand');
    return {
      refundStatus: REFUND_STATUS.FAILED,
      refundAmount: rupees,
      refundId: null,
      refundedAt: null,
      refundedBy: null,
    };
  }
  const refund = await refundService.refund(
    trial.id,
    { amountPaise: toPaise(rupees), reason, initiatedBy: by },
    { log },
  );
  return trialRefundFields(refund, by);
}

const refundText = (refund, rupees) =>
  refund.refundStatus === REFUND_STATUS.REFUNDED
    ? `₹${rupees} has been refunded (5-7 business days).`
    : refund.refundStatus === REFUND_STATUS.PENDING
      ? `Your refund of ₹${rupees} is being processed (5-7 business days).`
      : 'Our team will process your refund.';

const NO_REFUND = Object.freeze({ fields: {}, refundId: null });

/**
 * Records the refund of a paid trial in `tx`, not sent yet. Call it before any write in that
 * transaction (Firestore reads come first). Without a payments record the refund is marked
 * failed for an admin to settle offline.
 * @returns {Promise<{ fields: object, refundId: string | null }>} trial refund fields ("pending")
 */
async function recordTrialRefund(tx, trial, rupees, reason, by, log) {
  const payment = await paymentsRepository.findById(trial.id, { tx });
  if (!payment) {
    log.error({ trialId: trial.id }, 'Paid trial has no payment record: refund it by hand');
    return {
      fields: {
        refundStatus: REFUND_STATUS.FAILED,
        refundAmount: rupees,
        refundId: null,
        refundedAt: null,
        refundedBy: null,
      },
      refundId: null,
    };
  }
  const refund = await refundService.request(
    payment,
    { amountPaise: toPaise(rupees), reason, initiatedBy: by },
    { tx },
  );
  return {
    fields: {
      refundStatus: REFUND_STATUS.PENDING,
      refundAmount: rupees,
      refundId: refund.refundId,
      refundedAt: null,
      refundedBy: null,
    },
    refundId: refund.refundId,
  };
}

/**
 * After the commit: sends a refund recorded with the cancel. A crash before this is safe, the
 * payments job sends refunds still "requested".
 * @returns {Promise<object>} the trial's refund fields now
 */
async function sendTrialRefund(trialId, { fields, refundId }, by, log) {
  if (!refundId) return fields;
  const sent = await refundService.processRefund(trialId, refundId, { log });
  if (!sent) return fields;
  const latest = trialRefundFields(sent, by);
  if (latest.refundStatus !== fields.refundStatus) await trialsRepository.update(trialId, latest);
  return latest;
}

/**
 * Cancels a trial and records its refund (`rupees`, 0 = none) in one transaction, so a crash
 * can never leave a refunded trial booked or a cancelled trial without its refund; then sends
 * the refund.
 * @param {string[]} from statuses the trial may still be in (checked again in the transaction)
 * @returns {Promise<{ trial: object, refund: object } | null>} the trial as it was and its
 *   refund fields; null when it was changed meanwhile (nothing done)
 */
async function cancelTrial(trialId, { from, fields, rupees = 0, reason, by = 'system' }, log) {
  const done = await runTransaction(async (tx) => {
    const t = await trialsRepository.findById(trialId, { tx });
    if (!t || !from.includes(t.status)) return null;
    const refund =
      rupees > 0 && t.paymentId
        ? await recordTrialRefund(tx, t, rupees, reason, by, log)
        : NO_REFUND;
    await trialsRepository.update(trialId, { ...fields, ...refund.fields }, { tx });
    return { trial: t, refund };
  });
  if (!done) return null;
  return { trial: done.trial, refund: await sendTrialRefund(trialId, done.refund, by, log) };
}

const changedMeanwhile = () => new ConflictError('This trial was just changed. Please refresh.');

/**
 * Cancels a confirmed or proposed trial for a reason on the coach's side (the coach cancelled,
 * or the customer declined / didn't answer the coach's new time): a paid trial is refunded in
 * full. Tells the customer, and the coach when `coachNote` is given.
 */
async function cancelForCoachReason(trial, { reason, customerNote, coachNote }, log, now) {
  const done = await cancelTrial(
    trial.id,
    {
      from: [TRIAL_STATUS.CONFIRMED, TRIAL_STATUS.PROPOSED],
      fields: {
        status: TRIAL_STATUS.CANCELLED,
        cancelledBy: CANCELLED_BY.COACH,
        cancelReason: reason,
        cancelledAt: now,
        proposedStart: null,
      },
      rupees: trial.price > 0 ? trial.price : 0,
      reason: `Coaching trial cancelled: ${reason}`,
    },
    log,
  );
  if (!done) return false;
  const message = [
    customerNote ?? '',
    done.refund.refundStatus ? refundText(done.refund, trial.price) : '',
  ]
    .filter(Boolean)
    .join(' ');
  if (coachNote) await trialNotifications.changedForCoach(done.trial, coachNote, log);
  await trialNotifications.cancelled(done.trial, message, log);
  return true;
}

/** Marks a trial completed (coach or system) and tells the customer to see the coach's plans. */
async function complete(trial, by, log, now) {
  await trialsRepository.update(trial.id, {
    status: TRIAL_STATUS.COMPLETED,
    completedAt: now,
    completedBy: by,
  });
  await trialNotifications.completed(trial, log);
}

// ---------------------------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------------------------

export const trialsService = {
  settings: getTrialSettings,

  /**
   * The coach's trial slots on each bookable date (public): what customers pick from. Full
   * occurrences are listed with `full: true` (spotsLeft 0); times the coach is busy (a class, a
   * trial moved there) and dates too soon are left out.
   * @param {{ sportId?: string, mode?: string }} filter
   */
  async availableTimes(coachId, filter = {}, now = new Date()) {
    const [coach, settings, ctx] = await Promise.all([
      approvedCoach(coachId),
      getTrialSettings(),
      catalogContext(),
    ]);
    const [trials, planTimes] = await Promise.all([
      trialsRepository.listByCoach(coachId),
      planBusy(coachId, settings, now),
    ]);
    const view = slotContext(coach, ctx);
    const earliest = addMinutes(now, settings.minLeadMinutes);
    const slots = coach.trialSlots
      .filter((s) => s.active)
      .filter((s) => !filter.sportId || s.sportId === filter.sportId)
      .filter((s) => !filter.mode || s.mode === filter.mode)
      .sort((x, y) => x.start.localeCompare(y.start));

    const days = [];
    for (const date of bookableDates(settings, now)) {
      const offered = [];
      for (const slot of slots) {
        if (!runsOn(slot, date)) continue;
        const start = occurrenceStart(slot, date);
        if (start < earliest) continue;
        const end = addMinutes(start, slot.durationMinutes);
        const occurrence = { slotId: slot.id, start };
        const clash = (b) => overlaps(start, end, b.start, b.end);
        if (busyOf(trials, now, undefined, occurrence).some(clash) || planTimes.some(clash)) {
          continue; // the coach is busy then
        }
        const booked = placesTaken(trials, slot.id, start, now);
        const spotsLeft = Math.max(0, slot.capacity - booked);
        offered.push({ ...slotView(slot, view), booked, spotsLeft, full: spotsLeft === 0 });
      }
      if (offered.length) days.push({ date, day: dayOf(date), slots: offered });
    }
    return { trial: trialSummary(coach, toIst(now).date), days };
  },

  /**
   * Books a slot on a date. Free -> confirmed at once; paid -> Razorpay order, the place held
   * while paying. A slot takes up to `capacity` bookings per date.
   * @param {import('#src/middlewares/auth.js').AuthIdentity} identity
   */
  async request(identity, coachId, body, log = logger, now = new Date()) {
    const [coach, settings] = await Promise.all([approvedCoach(coachId), getTrialSettings()]);
    if (coach.uid && coach.uid === identity.uid) {
      throw new BadRequestError("You can't book a trial with yourself.");
    }
    const slot = activeSlot(coach, body.slotId);
    const studentIssue = studentProblem(slot, body);
    if (studentIssue) throw new BadRequestError(studentIssue);

    let venue = null;
    let homeArea = null;
    if (slot.mode === 'venue') {
      venue = await pickVenue(coach, slot.venueKey);
    } else {
      if (!body.homeArea || !body.homeAddress) {
        throw new BadRequestError('Enter the home area and address for an @Home trial.');
      }
      homeArea = body.homeArea;
      const covered =
        coach.homeWholeCity || coach.homeAreas.some((a) => slugify(a) === slugify(homeArea));
      if (!covered) {
        throw new BadRequestError(
          `This coach does not come to ${homeArea}. Areas covered: ${coach.homeAreas.join(', ')}.`,
        );
      }
    }

    const user = await usersRepository.findById(identity.uid);
    const customerName = user?.name || 'Customer';
    const customerPhone = user?.phone || identity.phoneNumber || null;

    // Check the date before creating any Razorpay order (unless this resumes the customer's
    // own unpaid booking, whose place it holds itself).
    const preview = await trialsRepository.listByCoach(coachId);
    if (!heldByUser(preview, identity.uid, now)) {
      checkOccurrence(
        slot,
        body.date,
        preview,
        await planBusy(coachId, settings, now),
        settings,
        now,
      );
    }

    // What the customer may change when resuming (the price does not depend on it).
    const details = {
      forWhom: body.forWhom,
      studentName: body.studentName,
      studentAge: body.studentAge,
      skillLevel: body.skillLevel,
      homeAddress: slot.mode === 'home' ? body.homeAddress : null,
      homeArea,
    };

    const commission = await trialCommissionFor(coachId, settings);
    const trialId = trialsRepository.newId();
    const trial = await runTransaction(async (tx) => {
      await trialsRepository.readCoachLock(coachId, tx);
      // The slot as it is now (a slot edit or a cancelled date is serialised by the lock).
      const fresh = await coachesRepository.findById(coachId, { tx });
      const current = fresh?.trialSlots.find((s) => s.id === slot.id && s.active);
      if (!current) throw new ConflictError('This trial was just changed. Please refresh.');
      const trials = await trialsRepository.listByCoach(coachId, { tx });

      // A double tap, a retry or a reopened app: the same trial and order come back, so one
      // customer never holds two places or pays twice.
      const own = heldByUser(trials, identity.uid, now);
      if (own) {
        const requested = fromIst(body.date, current.start);
        if (own.slotId !== current.id || requested?.getTime() !== own.start.getTime()) {
          throw new ConflictError(
            `You have an unpaid trial booking with this coach for ${formatIst(own.start)}. ` +
              'Pay for it or cancel it first.',
          );
        }
        const payment = await paymentsRepository.findById(own.id, { tx });
        if (payment?.status !== PAYMENT_STATUS.CREATED) {
          throw new ConflictError(
            'Your booking for this time is being completed. Check it in My trials.',
          );
        }
        await trialsRepository.update(own.id, details, { tx });
        trialsRepository.touchCoachLock(coachId, tx);
        return { ...own, ...details, resumed: true };
      }

      if (trials.some((t) => t.userUid === identity.uid && countsTowardsLimit(t, now))) {
        throw new ConflictError('You already have a trial with this coach (one trial per coach).');
      }
      const planTimes = await planBusy(coachId, settings, now, { tx });
      const start = checkOccurrence(current, body.date, trials, planTimes, settings, now);
      const paid = current.price > 0;
      const holdExpiresAt = paid ? addMinutes(now, config.payments.holdMinutes) : null;
      const data = {
        coachId,
        slotId: current.id,
        sportId: current.sportId,
        coachName: coach.name,
        coachPhone: coach.phone ?? null,
        userUid: identity.uid,
        customerName,
        customerPhone,
        ...details,
        mode: current.mode,
        venue,
        start,
        durationMinutes: current.durationMinutes,
        status: paid ? TRIAL_STATUS.AWAITING_PAYMENT : TRIAL_STATUS.CONFIRMED,
        proposedStart: null,
        proposalReason: null,
        price: current.price,
        ...splitTrialPrice(current.price, commission.percent),
        orderId: null,
        paymentId: null,
        paidAt: null,
        holdExpiresAt,
        refundStatus: REFUND_STATUS.NONE,
        refundAmount: null,
        refundId: null,
        refundedAt: null,
        refundedBy: null,
        cancelledBy: null,
        cancelReason: null,
        cancelledAt: null,
        completedAt: null,
        completedBy: null,
        reminderSentAt: null,
        outcomeReminderSentAt: null,
      };
      await trialsRepository.create(trialId, data, { tx });
      if (paid) {
        // The trial and its payment (same id) are written together.
        await paymentService.prepare(
          {
            purpose: PAYMENT_PURPOSE.COACHING_TRIAL,
            referenceId: trialId,
            userUid: identity.uid,
            amountPaise: toPaise(current.price),
            breakdown: trialBreakdown(data),
            metadata: { coachId, slotId: current.id },
            expiresAt: holdExpiresAt,
          },
          { tx, now, id: trialId },
        );
      }
      trialsRepository.touchCoachLock(coachId, tx);
      return { id: trialId, ...data };
    });

    const { resumed, ...booked } = trial;
    if (booked.price <= 0 && !resumed) {
      await trialNotifications.booked(booked, log);
      return { trial: trialViews.customer(booked, settings, now), payment: null };
    }
    // A gateway failure marks the payment failed and the trial expired (frees the place), 502.
    // For a resumed booking this returns the order it already has.
    const checkout = await paymentService.openCheckout(booked.id, { log });
    const orderId = checkout.checkout?.orderId ?? null;
    if (orderId && orderId !== booked.orderId) {
      await trialsRepository.update(booked.id, { orderId });
    }
    return {
      trial: trialViews.customer({ ...booked, orderId }, settings, now),
      payment: {
        paymentId: checkout.paymentId, // the app polls GET /api/payments/:paymentId after checkout
        orderId,
        amount: checkout.amountPaise, // paise
        currency: checkout.currency,
        keyId: checkout.checkout?.keyId,
        holdExpiresAt: booked.holdExpiresAt.toISOString(),
        checkout,
      },
    };
  },

  async listMine(uid, now = new Date()) {
    const [trials, settings] = await Promise.all([
      trialsRepository.listByUser(uid),
      getTrialSettings(),
    ]);
    return trials
      .reverse() // newest start first
      .map((t) => trialViews.customer(t, settings, now))
      .filter((t) => t.status !== TRIAL_STATUS.EXPIRED);
  },

  async getMine(uid, trialId, now = new Date()) {
    const [trial, settings] = await Promise.all([ownTrial(uid, trialId), getTrialSettings()]);
    return trialViews.customer(trial, settings, now);
  },

  /**
   * Customer cancels: unpaid holds are released; confirmed trials until the cut-off, with the
   * configured refund %; a coach's proposed time can always be declined (refunded in full).
   *
   * An unpaid trial goes through the payment's cancel (POST /api/payments/:id/cancel does the
   * same): Razorpay is asked first, because the money may already have gone through while the
   * webhook is on its way. Paid -> the trial is confirmed instead; still authorizing -> 409;
   * Razorpay unreachable -> 502 and nothing changes; nothing paid -> cancelled, time freed.
   */
  async cancelByCustomer(uid, trialId, log = logger, now = new Date()) {
    const [trial, settings] = await Promise.all([ownTrial(uid, trialId), getTrialSettings()]);
    const base = {
      status: TRIAL_STATUS.CANCELLED,
      cancelledBy: CANCELLED_BY.CUSTOMER,
      cancelledAt: now,
    };

    if (trial.status === TRIAL_STATUS.AWAITING_PAYMENT) {
      if (await paymentsRepository.findById(trial.id)) {
        await paymentStatusService.cancelForViewer(trial.id, { uid }, { log, now });
      }
      // Already cancelled (onExpired) or confirmed (paid after all) unless the payment hooks
      // could not update the trial; then it is cancelled here.
      const fresh = await trialsRepository.findById(trial.id);
      if (fresh?.status === TRIAL_STATUS.AWAITING_PAYMENT) {
        await trialsRepository.update(trial.id, {
          ...base,
          cancelReason: UNPAID_CANCEL_REASON,
          holdExpiresAt: null,
        });
      }
      return this.getMine(uid, trialId, now);
    }
    if (trial.status === TRIAL_STATUS.PROPOSED) {
      return this.declineProposal(uid, trialId, log, now);
    }
    if (trial.status !== TRIAL_STATUS.CONFIRMED) {
      throw new ConflictError(
        `This trial is ${trial.status.replace('_', ' ')} and cannot be cancelled.`,
      );
    }
    if (cutoffPassed(trial, settings, now)) {
      throw new ConflictError(
        `Trials can be cancelled up to ${settings.cancelCutoffHours} hours before the start.`,
      );
    }

    const rupees = trial.paymentId
      ? Math.round((trial.price * settings.customerCancelRefundPercent) / 100)
      : 0;
    const done = await cancelTrial(
      trial.id,
      {
        from: [TRIAL_STATUS.CONFIRMED],
        fields: { ...base, cancelReason: 'Cancelled by customer' },
        rupees,
        reason: 'Coaching trial cancelled by customer',
      },
      log,
    );
    if (!done) throw changedMeanwhile();
    const message =
      rupees > 0
        ? refundText(done.refund, rupees)
        : trial.paymentId
          ? 'This trial was non-refundable.'
          : '';
    await trialNotifications.changedForCoach(
      trial,
      `cancelled by the customer (was ${formatIst(trial.start)})`,
      log,
    );
    await trialNotifications.cancelled(trial, message, log);
    return this.getMine(uid, trialId, now);
  },

  /**
   * Customer moves a confirmed trial to another slot occurrence of the same coach, until the
   * cut-off. The new slot must have the same price and mode (nothing to pay or refund).
   */
  async reschedule(uid, trialId, body, log = logger, now = new Date()) {
    const [trial, settings] = await Promise.all([ownTrial(uid, trialId), getTrialSettings()]);
    if (trial.status !== TRIAL_STATUS.CONFIRMED) {
      throw new ConflictError('Only booked trials can be rescheduled.');
    }
    if (cutoffPassed(trial, settings, now)) {
      throw new ConflictError(
        `Trials can be rescheduled up to ${settings.cancelCutoffHours} hours before the start.`,
      );
    }
    const coach = await approvedCoach(trial.coachId);
    const slot = activeSlot(coach, body.slotId);
    if (slot.price !== (trial.price ?? 0) || slot.mode !== trial.mode) {
      throw new ConflictError(
        `Pick a ${trial.mode === 'home' ? '@Home' : 'venue'} trial with the same price ` +
          `(${trial.price ? `₹${trial.price}` : 'free'}), or cancel and book again.`,
      );
    }
    const studentIssue = studentProblem(slot, trial);
    if (studentIssue) throw new BadRequestError(studentIssue);
    const venue = slot.mode === 'venue' ? await pickVenue(coach, slot.venueKey) : null;

    const start = await runTransaction(async (tx) => {
      await trialsRepository.readCoachLock(trial.coachId, tx);
      const fresh = await coachesRepository.findById(trial.coachId, { tx });
      const current = fresh?.trialSlots.find((s) => s.id === slot.id && s.active);
      if (!current) throw new ConflictError('This trial was just changed. Please refresh.');
      const trials = await trialsRepository.listByCoach(trial.coachId, { tx });
      if (trials.find((t) => t.id === trial.id)?.status !== TRIAL_STATUS.CONFIRMED) {
        throw new ConflictError('This trial changed meanwhile. Please refresh.');
      }
      const planTimes = await planBusy(trial.coachId, settings, now, { tx });
      const next = checkOccurrence(current, body.date, trials, planTimes, settings, now, trial.id);
      await trialsRepository.update(
        trial.id,
        {
          start: next,
          slotId: current.id,
          sportId: current.sportId,
          durationMinutes: current.durationMinutes,
          venue,
          reminderSentAt: null,
        },
        { tx },
      );
      trialsRepository.touchCoachLock(trial.coachId, tx);
      return next;
    });
    await trialNotifications.changedForCoach(
      trial,
      `rescheduled from ${formatIst(trial.start)} to ${formatIst(start)}`,
      log,
    );
    return this.getMine(uid, trialId, now);
  },

  /**
   * Customer accepts the coach's proposed time: the trial is confirmed at that time. Runs under
   * the coach's lock, so it cannot race the coach proposing another time or cancelling, the
   * lapse job, or another booking: the time must still be free (the proposal held it; a class
   * added since would make it 409, and the customer can decline instead). The old slot place
   * was already released when the coach proposed.
   * @param {{ proposedStart?: Date }} [expected] the proposal the customer saw: 409 when the
   *   coach changed it meanwhile
   */
  async acceptProposal(uid, trialId, log = logger, now = new Date(), expected = {}) {
    const trial = await ownTrial(uid, trialId);
    if (trial.status !== TRIAL_STATUS.PROPOSED || !trial.proposedStart) {
      throw new ConflictError('There is no new time to accept for this trial.');
    }
    const settings = await getTrialSettings();
    const accepted = await runTransaction(async (tx) => {
      await trialsRepository.readCoachLock(trial.coachId, tx);
      const trials = await trialsRepository.listByCoach(trial.coachId, { tx });
      const current = trials.find((t) => t.id === trial.id);
      if (current?.status !== TRIAL_STATUS.PROPOSED || !current.proposedStart) {
        throw changedMeanwhile();
      }
      if (
        expected.proposedStart &&
        expected.proposedStart.getTime() !== current.proposedStart.getTime()
      ) {
        throw new ConflictError(
          `The coach changed the proposed time to ${formatIst(current.proposedStart)}. ` +
            'Please check it and accept again.',
        );
      }
      if (current.proposedStart <= now) {
        throw new ConflictError(
          'The proposed time has passed. Please cancel or contact the coach.',
        );
      }
      const planTimes = await planBusy(trial.coachId, settings, now, { tx });
      checkCoachFree(current.proposedStart, current.durationMinutes, trials, planTimes, now, {
        exceptId: current.id,
      });
      await trialsRepository.update(
        current.id,
        {
          status: TRIAL_STATUS.CONFIRMED,
          start: current.proposedStart,
          slotId: null, // a time of its own, no longer a place on the slot
          proposedStart: null,
          proposalReason: null,
          reminderSentAt: null,
          outcomeReminderSentAt: null,
        },
        { tx },
      );
      trialsRepository.touchCoachLock(trial.coachId, tx);
      return { ...current, status: TRIAL_STATUS.CONFIRMED, start: current.proposedStart };
    });
    await Promise.all([
      trialNotifications.changedForCoach(
        accepted,
        `the customer accepted the new time ${formatIst(accepted.start)}`,
        log,
      ),
      trialNotifications.rescheduleConfirmed(accepted, log),
    ]);
    return this.getMine(uid, trialId, now);
  },

  /** Customer declines the coach's proposed time: cancelled; a paid trial is refunded in full. */
  async declineProposal(uid, trialId, log = logger, now = new Date()) {
    const trial = await ownTrial(uid, trialId);
    if (trial.status !== TRIAL_STATUS.PROPOSED) {
      throw new ConflictError('There is no new time to decline for this trial.');
    }
    const done = await cancelForCoachReason(
      trial,
      {
        reason: "The customer declined the coach's new time",
        coachNote: 'the customer declined the new time; the trial is cancelled',
      },
      log,
      now,
    );
    if (!done) throw changedMeanwhile();
    return this.getMine(uid, trialId, now);
  },

  // ---------------------------------------------------------------- coach

  /** @param {'upcoming' | 'past' | undefined} period */
  async listForCoach(uid, period, now = new Date()) {
    const coach = await coachOf(uid);
    const [trials, settings] = await Promise.all([
      trialsRepository.listByCoach(coach.id),
      getTrialSettings(),
    ]);
    const shown = trials.filter(
      (t) => ![TRIAL_STATUS.AWAITING_PAYMENT, TRIAL_STATUS.EXPIRED].includes(t.status),
    );
    const isUpcoming = (t) =>
      [TRIAL_STATUS.CONFIRMED, TRIAL_STATUS.PROPOSED].includes(t.status) &&
      addMinutes(t.start, t.durationMinutes) > now;
    const list =
      period === 'upcoming'
        ? shown.filter(isUpcoming)
        : period === 'past'
          ? shown.filter((t) => !isUpcoming(t)).reverse()
          : shown;
    return list.map((t) => trialViews.coach(t, settings, now));
  },

  /**
   * The coach's trial ledger: every lead (paid and free) with the commission split, refunds and
   * net earnings, plus totals. `from` / `to` filter on the booking time.
   */
  async ledgerForCoach(uid, range = {}) {
    const coach = await coachOf(uid);
    return this.ledger(coach.id, range);
  },

  async ledger(coachId, { from, to } = {}) {
    const [trials, settings] = await Promise.all([
      trialsRepository.listByCoach(coachId),
      getTrialSettings(),
    ]);
    const commission = await trialCommissionFor(coachId, settings);
    return {
      coachId,
      // The % for the next paid trial (booked trials keep the % they were booked with).
      trialCommissionPercent: commission.percent,
      trialCommissionSource: commission.source,
      ...trialStatement(trials, { from, to }),
    };
  },

  /** Admin: a coach's trial ledger. */
  async adminLedger(coachId, range = {}) {
    const coach = await coachesRepository.findById(coachId);
    if (!coach) throw new NotFoundError('Coach not found');
    return this.ledger(coachId, range);
  },

  /** The coach can't make it: proposes another free time for this one customer. */
  async propose(uid, trialId, body, log = logger, now = new Date()) {
    const { coach, trial } = await coachTrial(uid, trialId);
    if (coach.status !== COACH_STATUS.APPROVED)
      throw new ForbiddenError('Your profile is not active.');
    if (![TRIAL_STATUS.CONFIRMED, TRIAL_STATUS.PROPOSED].includes(trial.status)) {
      throw new ConflictError('Only booked trials can be moved.');
    }
    if (trial.start <= now && trial.status === TRIAL_STATUS.CONFIRMED) {
      throw new ConflictError('This trial has already started.');
    }
    const settings = await getTrialSettings();
    const proposedStart = await runTransaction(async (tx) => {
      await trialsRepository.readCoachLock(coach.id, tx);
      const trials = await trialsRepository.listByCoach(coach.id, { tx });
      // Checked again under the lock: a trial cancelled or declined meanwhile must not come back.
      const current = trials.find((t) => t.id === trial.id);
      if (
        !current ||
        ![TRIAL_STATUS.CONFIRMED, TRIAL_STATUS.PROPOSED].includes(current.status) ||
        (current.status === TRIAL_STATUS.CONFIRMED && current.start <= now)
      ) {
        throw changedMeanwhile();
      }
      const next = checkProposedStart(
        body,
        trial.durationMinutes,
        trials,
        await planBusy(coach.id, settings, now, { tx }),
        settings,
        now,
        trial.id,
      );
      await trialsRepository.update(
        trial.id,
        {
          status: TRIAL_STATUS.PROPOSED,
          proposedStart: next,
          proposalReason: body.reason ?? null,
          reminderSentAt: null,
        },
        { tx },
      );
      trialsRepository.touchCoachLock(coach.id, tx);
      return next;
    });
    await trialNotifications.proposed(
      { ...trial, proposedStart, proposalReason: body.reason ?? null },
      log,
    );
    return trialViews.coach(await trialsRepository.findById(trialId), settings, now);
  },

  /**
   * After the start time: completed or no-show (no refund for a no-show). A completed trial
   * tells the customer to see the coach's plans.
   */
  async markOutcome(uid, trialId, outcome, log = logger, now = new Date()) {
    const { trial } = await coachTrial(uid, trialId);
    if (trial.status !== TRIAL_STATUS.CONFIRMED) {
      throw new ConflictError(`This trial is ${trial.status.replace('_', ' ')}.`);
    }
    if (trial.start > now) throw new ConflictError('You can mark the trial once it has started.');
    if (outcome === TRIAL_STATUS.COMPLETED) {
      await complete(trial, 'coach', log, now);
    } else {
      await trialsRepository.update(trial.id, {
        status: outcome,
        completedAt: now,
        completedBy: 'coach',
      });
    }
    return trialViews.coach(
      await trialsRepository.findById(trialId),
      await getTrialSettings(),
      now,
    );
  },

  /**
   * The coach cancels one trial (confirmed and not started yet, or waiting on a proposed time):
   * a paid trial is refunded in full and the customer is told why.
   */
  async cancelByCoach(uid, trialId, { reason }, log = logger, now = new Date()) {
    const { trial } = await coachTrial(uid, trialId);
    const upcoming = trial.status === TRIAL_STATUS.CONFIRMED && trial.start > now;
    if (!upcoming && trial.status !== TRIAL_STATUS.PROPOSED) {
      throw new ConflictError(
        trial.status === TRIAL_STATUS.CONFIRMED
          ? 'This trial has already started. Mark it completed or no-show instead.'
          : `This trial is ${trial.status.replace('_', ' ')} and cannot be cancelled.`,
      );
    }
    const done = await cancelForCoachReason(
      trial,
      { reason: `Cancelled by the coach: ${reason}`, customerNote: `Reason: ${reason}.` },
      log,
      now,
    );
    if (!done) throw changedMeanwhile();
    return trialViews.coach(
      await trialsRepository.findById(trialId),
      await getTrialSettings(),
      now,
    );
  },

  // ---------------------------------------------------------------- admin

  /** @param {{ status?: string, coachId?: string, refund?: string }} query */
  async adminList(query, now = new Date()) {
    const [all, settings] = await Promise.all([
      query.status ? trialsRepository.listByStatus(query.status) : trialsRepository.listAll(),
      getTrialSettings(),
    ]);
    return all
      .filter((t) => !query.coachId || t.coachId === query.coachId)
      .filter((t) => !query.refund || t.refundStatus === query.refund)
      .reverse()
      .map((t) => trialViews.admin(t, settings, now));
  },

  /** Admin cancels (e.g. the coach can't do it at all). A paid trial becomes "refund due". */
  async adminCancel(trialId, reason, log = logger, now = new Date()) {
    const trial = await trialsRepository.findById(trialId);
    if (!trial) throw new NotFoundError('Trial not found');
    if (!ACTIVE_TRIAL_STATUSES.includes(trial.status)) {
      throw new ConflictError(`This trial is already ${trial.status.replace('_', ' ')}.`);
    }
    const refundDue = Boolean(trial.paymentId);
    await trialsRepository.update(trial.id, {
      status: TRIAL_STATUS.CANCELLED,
      cancelledBy: CANCELLED_BY.ADMIN,
      cancelReason: reason,
      cancelledAt: now,
      holdExpiresAt: null,
      ...(refundDue && { refundStatus: REFUND_STATUS.DUE, refundAmount: trial.price }),
    });
    if (trial.status === TRIAL_STATUS.AWAITING_PAYMENT) {
      // Close the unpaid payment too; a payment that still arrives is refunded in full.
      await paymentService.expire(trial.id, { log, now });
    }
    await trialNotifications.changedForCoach(trial, `cancelled by TurfBuddie (${reason})`, log);
    await trialNotifications.cancelled(
      trial,
      refundDue ? `Our team will refund your ₹${trial.price}.` : '',
      log,
    );
    return trialViews.admin(
      await trialsRepository.findById(trialId),
      await getTrialSettings(),
      now,
    );
  },

  /**
   * Refunds a trial marked "refund due" (or whose refund failed) through the refund engine,
   * or records a refund made outside Razorpay (`offline`).
   */
  async adminRefund(trialId, { offline = false } = {}, adminUid, log = logger, now = new Date()) {
    const trial = await trialsRepository.findById(trialId);
    if (!trial) throw new NotFoundError('Trial not found');
    if (![REFUND_STATUS.DUE, REFUND_STATUS.FAILED].includes(trial.refundStatus)) {
      throw new ConflictError('This trial has no refund due.');
    }
    if (!trial.paymentId) throw new ConflictError('This trial was not paid online.');
    const rupees = trial.refundAmount ?? trial.price;

    if (offline) {
      await trialsRepository.update(trial.id, {
        refundStatus: REFUND_STATUS.REFUNDED,
        refundAmount: rupees,
        refundedAt: now,
        refundedBy: adminUid,
      });
    } else {
      const refund = await refundRupees(
        trial,
        rupees,
        'Coaching trial refund by admin',
        log,
        adminUid,
      );
      await trialsRepository.update(trial.id, {
        ...refund,
        refundedBy: refund.refundStatus === REFUND_STATUS.REFUNDED ? adminUid : null,
      });
      // Refunds stay "pending" while the payments job retries them; "failed" means it gave up
      // (or there is no online payment record).
      if (refund.refundStatus === REFUND_STATUS.FAILED) {
        throw new BadGatewayError(
          'The refund could not be made online. Refund it in the Razorpay dashboard and mark it offline.',
        );
      }
      await trialNotifications.cancelled(trial, refundText(refund, rupees), log);
    }
    return trialViews.admin(
      await trialsRepository.findById(trialId),
      await getTrialSettings(),
      now,
    );
  },

  /**
   * The coach (or an admin) cancelled a slot date: every booking on it is cancelled. Paid ones
   * are refunded in full through the refund engine; unpaid ones have their payment closed (a
   * payment that still arrives is refunded). Each customer is told on WhatsApp.
   * @param {'coach' | 'admin'} by
   * @returns {Promise<{ id: string, refund: object | null }[]>}
   */
  async cancelOccurrence(coach, slot, start, { reason, by }, log = logger, now = new Date()) {
    const booked = (await trialsRepository.listByCoach(coach.id)).filter(
      (t) =>
        inOccurrence(t, slot.id, start) &&
        [TRIAL_STATUS.CONFIRMED, TRIAL_STATUS.AWAITING_PAYMENT].includes(t.status),
    );
    const done = [];
    for (const { id } of booked) {
      // Each in its own transaction: a payment completing meanwhile is seen, not overwritten.
      const outcome = await runTransaction(async (tx) => {
        const t = await trialsRepository.findById(id, { tx });
        if (
          !t ||
          !inOccurrence(t, slot.id, start) ||
          ![TRIAL_STATUS.CONFIRMED, TRIAL_STATUS.AWAITING_PAYMENT].includes(t.status)
        ) {
          return null;
        }
        const paid = t.status === TRIAL_STATUS.CONFIRMED && Boolean(t.paymentId) && t.price > 0;
        // The refund is recorded with the cancel (reads first), sent after the commit.
        const recorded = paid
          ? await recordTrialRefund(tx, t, t.price, `Trial date cancelled by the ${by}`, by, log)
          : NO_REFUND;
        await trialsRepository.update(
          id,
          {
            status: TRIAL_STATUS.CANCELLED,
            cancelledBy: by === 'admin' ? CANCELLED_BY.ADMIN : CANCELLED_BY.COACH,
            cancelReason: reason,
            cancelledAt: now,
            holdExpiresAt: null,
            ...recorded.fields,
          },
          { tx },
        );
        return { trial: t, paid, recorded };
      });
      if (!outcome) continue;
      const { trial, paid, recorded } = outcome;
      if (trial.status === TRIAL_STATUS.AWAITING_PAYMENT) {
        await paymentService.expire(trial.id, { log, now });
      }
      const refund = paid ? await sendTrialRefund(trial.id, recorded, by, log) : null;
      await trialNotifications.cancelled(
        trial,
        `The coach can't hold the trial that day (${reason}).` +
          (refund ? ` ${refundText(refund, trial.price)}` : ''),
        log,
      );
      done.push({
        id: trial.id,
        refund: refund && { status: refund.refundStatus, amount: refund.refundAmount },
      });
    }
    log.info(
      { coachId: coach.id, slotId: slot.id, cancelled: done.length },
      'Trial date cancelled',
    );
    return done;
  },

  async getSettings() {
    return getTrialSettings();
  },

  async updateSettings(patch) {
    const merged = { ...(await getTrialSettings()), ...patch };
    await trialsRepository.saveSettings(merged);
    return getTrialSettings();
  },

  /** Weekly working hours (IST) for a coach: one-to-one plan classes are picked inside them. */
  async setAvailability(coachId, availability) {
    const coach = await coachesRepository.findById(coachId);
    if (!coach) throw new NotFoundError('Coach not found');
    const problem = availabilityProblem(availability);
    if (problem) throw new BadRequestError(problem);
    await coachesRepository.update(coachId, { availability });
  },

  // ---------------------------------------------------------------- jobs

  /**
   * Run every ~15 minutes: releases unpaid holds and sends reminders.
   * @returns {Promise<{ expired: number, reminded: number }>}
   */
  async runDueJobs({ now = new Date(), log = logger } = {}) {
    const settings = await getTrialSettings();
    let expired = 0;
    for (const t of await trialsRepository.listByStatus(TRIAL_STATUS.AWAITING_PAYMENT)) {
      if (t.holdExpiresAt && t.holdExpiresAt <= now) {
        await trialsRepository.update(t.id, { status: TRIAL_STATUS.EXPIRED });
        expired += 1;
      }
    }
    let reminded = 0;
    let outcomeReminded = 0;
    let autoCompleted = 0;
    for (const t of await trialsRepository.listByStatus(TRIAL_STATUS.CONFIRMED)) {
      const due = addMinutes(t.start, -settings.reminderMinutesBefore);
      if (!t.reminderSentAt && t.start > now && due <= now) {
        await trialNotifications.reminders(t, log);
        await trialsRepository.update(t.id, { reminderSentAt: now });
        reminded += 1;
        continue;
      }
      // Ended but not marked: remind the coach, then mark it completed.
      const end = addMinutes(t.start, t.durationMinutes);
      if (
        settings.autoCompleteHours > 0 &&
        addMinutes(end, settings.autoCompleteHours * 60) <= now
      ) {
        await complete(t, 'system', log, now);
        autoCompleted += 1;
      } else if (
        !t.outcomeReminderSentAt &&
        addMinutes(end, settings.outcomeReminderMinutesAfter) <= now
      ) {
        await trialNotifications.outcomeReminder(t, log);
        await trialsRepository.update(t.id, { outcomeReminderSentAt: now });
        outcomeReminded += 1;
      }
    }
    // A new time the customer never answered: cancelled once it passes, refunded in full.
    let proposalsLapsed = 0;
    for (const t of await trialsRepository.listByStatus(TRIAL_STATUS.PROPOSED)) {
      if (t.proposedStart && t.proposedStart <= now) {
        const done = await cancelForCoachReason(
          t,
          {
            reason: "The customer didn't answer the coach's new time",
            customerNote: "You didn't confirm the coach's new time.",
            coachNote: "the customer didn't answer the new time; the trial is cancelled",
          },
          log,
          now,
        );
        if (done) proposalsLapsed += 1;
      }
    }
    return { expired, reminded, outcomeReminded, autoCompleted, proposalsLapsed };
  },
};

// ---------------------------------------------------------------------------------------------
// Payments platform: purpose coaching_trial (payment id = trial id)
//
// Paid trials are completed only by the Razorpay webhook (or a status read / the payments job
// asking Razorpay). Every hook is idempotent, so a repeated event changes nothing.
//
//   fulfil          inside the capture transaction: confirms the trial when it can still take
//                   place; otherwise the trial is cancelled with refundStatus "pending" and the
//                   payment is refunded in full by the refund engine (retried until it goes
//                   through). A payment that arrives after the hold ran out is accepted only if
//                   the time is still free and the customer has no other trial with the coach.
//   onFulfilled     WhatsApp: booked (customer, coach, team)
//   onRejected      WhatsApp: refunded and why; also marks the trial when the platform
//                   rejected the payment before fulfil ran (amount mismatch)
//   onRefundUpdated keeps the trial's refund fields in step (pending -> refunded / failed)
//   onExpired       never paid -> expired; checkout cancelled -> cancelled; the time is freed
//   getResult       { trialId } for GET /api/payments/:id
// ---------------------------------------------------------------------------------------------

/** Why a paid trial is refunded instead of confirmed (stored reason -> customer message). */
export const TRIAL_REJECT_REASONS = Object.freeze({
  'Time no longer available': 'the time was booked by someone else while you were paying',
  'Trial full': 'the trial filled up while you were paying',
  'Trial no longer offered': 'the coach no longer offers this trial at that time',
  'Trial time passed': 'the trial time had passed when the payment arrived',
  'Already has a trial with this coach': 'you already have a trial with this coach',
  'Booking cancelled': 'the booking was cancelled before the payment arrived',
  'Coach not available': 'the coach is not taking trials right now',
  'Trial not found': 'the booking could not be found',
  'Paid amount does not match the order': 'the amount paid did not match the booking',
});

const rejectMessage = (reason) =>
  TRIAL_REJECT_REASONS[reason] ?? 'the booking could not be completed';

/** Why this trial can no longer be confirmed by a payment (null: it can). */
function rejectReason(trial, { coach, trials, planTimes, now }) {
  if (![TRIAL_STATUS.AWAITING_PAYMENT, TRIAL_STATUS.EXPIRED].includes(trial.status)) {
    return 'Booking cancelled';
  }
  if (trial.start <= now) return 'Trial time passed';
  if (coach?.status !== COACH_STATUS.APPROVED) return 'Coach not available';
  const otherTrial = trials.some(
    (t) => t.id !== trial.id && t.userUid === trial.userUid && countsTowardsLimit(t, now),
  );
  if (otherTrial) return 'Already has a trial with this coach';

  // While the trial's own hold runs, its place is guaranteed. After it ran out the payment is a
  // new booking: the slot must still run then and have a place left.
  const occurrence = trial.slotId ? { slotId: trial.slotId, start: trial.start } : undefined;
  const held = trial.status === TRIAL_STATUS.AWAITING_PAYMENT && !holdRanOut(trial, now);
  if (occurrence && !held) {
    const slot = coach.trialSlots.find((s) => s.id === trial.slotId);
    const date = toIst(trial.start).date;
    if (
      !slot ||
      !runsOn(slot, date) ||
      occurrenceStart(slot, date).getTime() !== trial.start.getTime()
    ) {
      return 'Trial no longer offered';
    }
    if (placesTaken(trials, slot.id, trial.start, now, trial.id) >= slot.capacity) {
      return 'Trial full';
    }
  }
  const end = addMinutes(trial.start, trial.durationMinutes);
  const clash = (b) => overlaps(trial.start, end, b.start, b.end);
  // Other trials (not those sharing its slot occurrence) and the coach's classes.
  if (busyOf(trials, now, trial.id, occurrence).some(clash) || planTimes.some(clash)) {
    return 'Time no longer available';
  }
  return null;
}

async function fulfil(payment, { tx, gatewayPayment, now }) {
  // Reads first (Firestore transactions).
  const existing = await trialsRepository.findById(payment.referenceId, { tx });
  if (!existing) return { reject: 'Trial not found' };
  await trialsRepository.readCoachLock(existing.coachId, tx);
  const trial = await trialsRepository.findById(existing.id, { tx });
  if (trial.paymentId) return { ok: true, result: { trialId: trial.id } };
  const settings = await getTrialSettings();
  const [coach, trials, planTimes] = await Promise.all([
    coachesRepository.findById(trial.coachId, { tx }),
    trialsRepository.listByCoach(trial.coachId, { tx }),
    planBusy(trial.coachId, settings, now, { tx }),
  ]);

  const reason = rejectReason(trial, { coach, trials, planTimes, now });
  const paid = { paymentId: gatewayPayment.id, paidAt: now, holdExpiresAt: null };
  if (!reason) {
    await trialsRepository.update(trial.id, { ...paid, status: TRIAL_STATUS.CONFIRMED }, { tx });
    trialsRepository.touchCoachLock(trial.coachId, tx);
    return { ok: true, result: { trialId: trial.id } };
  }
  await trialsRepository.update(
    trial.id,
    {
      ...paid,
      status: TRIAL_STATUS.CANCELLED,
      cancelledAt: trial.cancelledAt ?? now,
      // A trial cancelled before payment keeps the reason it was cancelled for.
      cancelReason: trial.cancelReason ?? rejectMessage(reason),
      refundStatus: REFUND_STATUS.PENDING,
      refundAmount: trial.price,
    },
    { tx },
  );
  return { reject: reason };
}

async function onRejected(payment, reason, log = logger) {
  let trial = await trialsRepository.findById(payment.referenceId);
  if (!trial) return;
  if (!trial.paymentId) {
    // Rejected by the platform itself (the amount paid did not match), so fulfil() never ran:
    // the trial must still show the refund. The refund may already have been sent (that
    // happens before this hook), so its progress is read from the payment.
    const fresh = (await paymentsRepository.findById(payment.id)) ?? payment;
    const refund = fresh.refunds.find((r) => r.gatewayPaymentId === fresh.gatewayPaymentId);
    const now = new Date();
    const fields = {
      paymentId: payment.gatewayPaymentId,
      paidAt: payment.paidAt ? new Date(payment.paidAt) : now,
      holdExpiresAt: null,
      status: TRIAL_STATUS.CANCELLED,
      cancelledAt: trial.cancelledAt ?? now,
      cancelReason: trial.cancelReason ?? rejectMessage(reason),
      ...(refund
        ? trialRefundFields(refund)
        : { refundStatus: REFUND_STATUS.PENDING, refundAmount: trial.price }),
    };
    await trialsRepository.update(trial.id, fields);
    trial = { ...trial, ...fields };
  }
  const rupees = trial.refundAmount ?? trial.price;
  await trialNotifications.cancelled(
    trial,
    `Your payment of ₹${rupees} is being refunded (5-7 business days) because ${rejectMessage(reason)}.`,
    log,
  );
}

registerPurpose(PAYMENT_PURPOSE.COACHING_TRIAL, {
  fulfil,

  async onFulfilled(payment, _result, log) {
    const trial = await trialsRepository.findById(payment.referenceId);
    if (trial) await trialNotifications.booked(trial, log);
  },

  onRejected,

  /** Never paid (or the checkout was cancelled): the held time is released. */
  async onExpired(payment) {
    const trial = await trialsRepository.findById(payment.referenceId);
    if (trial?.status !== TRIAL_STATUS.AWAITING_PAYMENT) return;
    if (payment.cancelledAt) {
      await trialsRepository.update(trial.id, {
        status: TRIAL_STATUS.CANCELLED,
        cancelledBy: CANCELLED_BY.CUSTOMER,
        cancelReason: UNPAID_CANCEL_REASON,
        cancelledAt: new Date(payment.cancelledAt),
        holdExpiresAt: null,
      });
      return;
    }
    await trialsRepository.update(trial.id, { status: TRIAL_STATUS.EXPIRED });
  },

  /** Keeps the trial's refund fields in step with the refund engine. */
  async onRefundUpdated(payment, refund) {
    // Only refunds of the trial's own payment (not of an extra payment on the same order).
    if (refund.gatewayPaymentId !== payment.gatewayPaymentId) return;
    const trial = await trialsRepository.findById(payment.referenceId);
    // Not marked paid yet: onRejected records the refund with its latest progress.
    if (!trial?.paymentId) return;
    const fields = trialRefundFields(refund, refund.initiatedBy ?? 'system');
    // Never move an accepted refund back (e.g. an older failed attempt reported late).
    if (
      trial.refundStatus === REFUND_STATUS.REFUNDED &&
      fields.refundStatus !== REFUND_STATUS.REFUNDED
    ) {
      return;
    }
    await trialsRepository.update(trial.id, fields);
  },

  async getResult(payment) {
    return { trialId: payment.referenceId };
  },
});
