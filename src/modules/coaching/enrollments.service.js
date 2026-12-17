/**
 * Buying and renewing coaching plans (chunk 3a). See plan.model.js for the lifecycle.
 *
 * Rules agreed with the client:
 *   - The plan starts on the payment day and runs the chosen number of calendar months.
 *   - The customer pays the coach's price + the platform fee, online in the app; renewing is
 *     paying again (any time while the plan is active; the new period starts after the current
 *     one). Autopay comes in chunk 3c.
 *   - TurfBuddie keeps the platform fee and the commission (₹ per student per month, agreed per
 *     coach); the coach's share is recorded and paid by hand (coach-payouts.js).
 *   - Group batches are full at their capacity; one-to-one students pick weekly slots inside the
 *     coach's hours, which then can't be booked by anyone else (trials included).
 *   - No points or coupons on plans.
 * Cancelling an active plan, attendance and make-up sessions come in chunk 3b.
 */
import { config } from '#src/config/index.js';
import { runTransaction } from '#src/core/db/transaction.js';
import {
  AppError,
  BadGatewayError,
  BadRequestError,
  ConflictError,
  NotFoundError,
} from '#src/core/errors/index.js';
import { logger } from '#src/core/logger.js';
import { fromPaise } from '#src/modules/payments/money.js';
import {
  PAYMENT_PURPOSE,
  REFUND_STATUS as PAYMENT_REFUND_STATUS,
} from '#src/modules/payments/payment.model.js';
import { paymentService } from '#src/modules/payments/payment.service.js';
import { paymentsRepository } from '#src/modules/payments/payments.repository.js';
import { registerPurpose } from '#src/modules/payments/purposes.js';
import { refundService } from '#src/modules/payments/refund.service.js';
import { usersRepository } from '#src/modules/users/users.repository.js';

import { coachPayouts } from './coach-payouts.js';
import { coachesRepository } from './coaches.repository.js';
import { COACH_STATUS, WEEKDAYS, slugify } from './coaching.model.js';
import {
  CANCELLED_BY,
  ENROLLMENT_STATUS,
  PAYMENT_KIND,
  PLAN_FORMAT,
  PLAN_PAYMENT_STATUS,
  PLAN_REFUND_STATUS,
  TRANSFER_STATUS,
} from './plan.model.js';
import { planNotifications } from './plan-notifications.js';
import { addDays, daysBetween, endDateFor, priceBreakdown, todayIst } from './plan-pricing.js';
import { slotFitsAvailability, slotsProblem } from './plan-schedule.js';
import { cancellationQuote } from './plan-sessions.js';
import { plansRepository } from './plans.repository.js';
import {
  assertSlotFree,
  commitmentsOf,
  holdsPlace,
  oneOffTimes,
  readCoachWeek,
  seatsTaken,
} from './plans.service.js';
import { sessionsService } from './sessions.service.js';
import { addMinutes } from './trial-time.js';
import { trialsRepository } from './trials.repository.js';

const STALE_RENEWAL_MS = 24 * 60 * 60_000;

const iso = (d) => (d ? d.toISOString() : null);
const feeRate = () => config.payments.coachingPlatformFeeRate;

// ---------------------------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------------------------

const customerPayment = (p) => ({
  id: p.id,
  kind: p.kind,
  months: p.months,
  price: p.planPrice,
  platformFee: p.platformFee,
  total: p.total,
  status: p.status,
  paidAt: iso(p.paidAt),
  periodStart: p.periodStart ?? null,
  periodEnd: p.periodEnd ?? null,
  razorpayPaymentId: p.razorpayPaymentId ?? null,
  refund: p.refundStatus ? { status: p.refundStatus, amount: p.refundAmount ?? null } : null,
});

const adminPayment = (p) => ({
  ...customerPayment(p),
  enrollmentId: p.enrollmentId,
  coachId: p.coachId,
  planId: p.planId,
  userUid: p.userUid,
  amountPaise: p.amountPaise,
  commissionPerMonth: p.commissionPerMonth,
  commission: p.commission,
  coachShare: p.coachShare,
  razorpayOrderId: p.razorpayOrderId,
  failureReason: p.failureReason ?? null,
  refund: p.refundStatus
    ? {
        status: p.refundStatus,
        amount: p.refundAmount ?? null,
        refundId: p.refundId ?? null,
        reason: p.refundReason ?? null,
        error: p.refundError ?? null,
      }
    : null,
  // The coach's share: "none" = owed, "paid_offline" = an admin paid it.
  transfer: {
    status: p.transferStatus,
    at: iso(p.transferAt),
    note: p.transferNote ?? null,
  },
  coachRefund: p.reversalStatus
    ? {
        status: p.reversalStatus,
        amount: p.reversalAmount ?? null,
        note: p.reversalError ?? null,
      }
    : null,
  createdAt: iso(p.createdAt),
});

function baseView(e, now) {
  const active = e.status === ENROLLMENT_STATUS.ACTIVE;
  return {
    id: e.id,
    status: e.status,
    coach: { id: e.coachId, name: e.coachName },
    plan: { id: e.planId, name: e.planName, sportId: e.sportId, format: e.format, mode: e.mode },
    schedule: e.schedule,
    sessionsPerWeek: e.sessionsPerWeek,
    sessionMinutes: e.sessionMinutes,
    venue: e.venue ? { ...e.venue } : null,
    homeArea: e.homeArea ?? null,
    homeAddress: e.homeAddress ?? null,
    student: {
      forWhom: e.forWhom,
      name: e.studentName,
      age: e.studentAge,
      skillLevel: e.skillLevel,
    },
    startDate: e.startDate ?? null,
    endDate: e.endDate ?? null,
    daysLeft: active && e.endDate ? Math.max(0, daysBetween(todayIst(now), e.endDate) + 1) : null,
  };
}

export const enrollmentViews = {
  customer: (e, payments = [], now = new Date()) => ({
    ...baseView(e, now),
    canRenew: e.status === ENROLLMENT_STATUS.ACTIVE,
    canCancel: [ENROLLMENT_STATUS.AWAITING_PAYMENT, ENROLLMENT_STATUS.ACTIVE].includes(e.status),
    cancelSummary: e.cancelSummary ?? null,
    holdExpiresAt: e.status === ENROLLMENT_STATUS.AWAITING_PAYMENT ? iso(e.holdExpiresAt) : null,
    payments: payments.filter((p) => p.status !== PLAN_PAYMENT_STATUS.EXPIRED).map(customerPayment),
    createdAt: iso(e.createdAt),
  }),
  coach: (e, now = new Date()) => ({
    ...baseView(e, now),
    customer: { name: e.customerName, phone: e.customerPhone ?? null },
  }),
  admin: (e, payments = [], now = new Date()) => ({
    ...baseView(e, now),
    userUid: e.userUid,
    customer: { name: e.customerName, phone: e.customerPhone ?? null },
    monthsPaid: e.monthsPaid,
    holdExpiresAt: iso(e.holdExpiresAt),
    renewalReminderFor: e.renewalReminderFor ?? null,
    cancelReason: e.cancelReason ?? null,
    cancelledAt: iso(e.cancelledAt),
    cancelledBy: e.cancelledBy ?? null,
    cancelSummary: e.cancelSummary ?? null,
    endedAt: iso(e.endedAt),
    payments: payments.map(adminPayment),
    createdAt: iso(e.createdAt),
    updatedAt: iso(e.updatedAt),
  }),
  payment: adminPayment,
};

// ---------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------

async function approvedCoach(coachId) {
  const coach = await coachesRepository.findById(coachId);
  if (!coach || coach.status !== COACH_STATUS.APPROVED) throw new NotFoundError('Coach not found');
  return coach;
}

async function ownEnrollment(uid, id) {
  const e = await plansRepository.findEnrollment(id);
  if (!e || e.userUid !== uid) throw new NotFoundError('Plan not found');
  return e;
}

async function commissionOf(coachId) {
  return (await plansRepository.findFinance(coachId))?.commissionPerStudentMonth ?? null;
}

/** Price for a plan length, or a clear error. */
function quote(plan, months, commission) {
  if (commission === null) throw new ConflictError('This coach is not taking plan bookings yet.');
  const option = plan.prices.find((o) => o.months === months);
  if (!option) {
    throw new BadRequestError(
      `This plan is sold for ${plan.prices.map((o) => `${o.months} month${o.months > 1 ? 's' : ''}`).join(', ')}.`,
    );
  }
  const pricing = priceBreakdown({
    price: option.price,
    months,
    commissionPerMonth: commission,
    feeRate: feeRate(),
  });
  if (pricing.coachShare < 1) throw new ConflictError('This plan is not available right now.');
  return pricing;
}

/** Whether the seat (group) or the weekly slots (one-to-one) are still free for `e`. */
function placeStillFree(e, week, now) {
  if (e.format === PLAN_FORMAT.GROUP) {
    const plan = week.plans.find((p) => p.id === e.planId);
    return Boolean(plan) && seatsTaken(plan, week.enrollments, now, e.id) < plan.capacity;
  }
  const commitments = commitmentsOf(week.plans, week.enrollments, now, {
    exceptEnrollmentId: e.id,
  });
  try {
    for (const slot of e.schedule)
      assertSlotFree(slot, e.sessionMinutes, commitments, oneOffTimes(week, now));
    return true;
  } catch {
    return false;
  }
}

const newPaymentFields = (pricing) => ({
  ...pricing,
  status: PLAN_PAYMENT_STATUS.PENDING,
  razorpayPaymentId: null,
  paidAt: null,
  periodStart: null,
  periodEnd: null,
  failureReason: null,
  failedPaymentIds: [],
  refundStatus: null,
  refundId: null,
  refundAmount: null,
  refundReason: null,
  refundError: null,
  transferStatus: TRANSFER_STATUS.NONE,
  transferAt: null,
  transferNote: null,
  reversalStatus: null,
  reversalAmount: null,
  reversalError: null,
});

/** What the app needs to pay (`paymentId` = planPaymentId, polled at GET /api/payments/:id). */
const checkout = (open, payment, holdExpiresAt) => ({
  planPaymentId: payment.id,
  paymentId: open.paymentId,
  orderId: open.checkout?.orderId ?? null,
  amount: open.amountPaise, // paise
  currency: open.currency,
  keyId: open.checkout?.keyId,
  holdExpiresAt: iso(holdExpiresAt),
  checkout: open,
  breakdown: {
    price: payment.planPrice,
    platformFee: payment.platformFee,
    total: payment.total,
    months: payment.months,
  },
});

/** After a payment became a plan period: the messages. */
async function afterPaid(enrollmentId, paymentId, log) {
  const [enrollment, payment] = await Promise.all([
    plansRepository.findEnrollment(enrollmentId),
    plansRepository.findPayment(paymentId),
  ]);
  await planNotifications.purchased(enrollment, payment, log);
}

/** Refund quote for cancelling `e` now. */
async function quoteFor(e, overrideCurrent, now) {
  const settings = await plansRepository.getSettings();
  const { stats, payments, today } = await sessionsService.statsFor(e, now);
  return {
    ...cancellationQuote({ payments, today, stats, settings, overrideCurrent }),
    payments,
  };
}

const quoteView = (q) => ({
  attendancePercent: q.attendancePercent,
  sessionsHeld: q.sessionsHeld,
  sessionsAttended: q.sessionsAttended,
  makeupsOwed: q.makeupsOwed,
  rule: q.rule,
  currentPeriod: q.currentPeriod,
  refunds: q.refunds.map((r) => ({ part: r.part, amount: r.amount })),
  refundTotal: q.refundTotal,
});

const rupeeText = (n) => `₹${Number(n).toLocaleString('en-IN')}`;

/** The money split of a plan payment, for the payments platform (and its ledger). */
const breakdownOf = (pricing, coachId) => ({
  basePaise: pricing.planPrice * 100,
  platformFeePaise: pricing.amountPaise - pricing.planPrice * 100,
  commissionPaise: pricing.commission * 100,
  payeeSharePaise: pricing.coachSharePaise,
  payee: { type: 'coach', id: coachId },
});

/**
 * Writes a plan payment and its payments-platform payment (same id) in `tx`. The caller opens
 * the checkout after the commit (paymentService.openCheckout).
 */
async function preparePlanPayment(tx, paymentId, payment, expiresAt, now) {
  await plansRepository.createPayment(paymentId, payment, { tx });
  await paymentService.prepare(
    {
      purpose: PAYMENT_PURPOSE.COACHING_PLAN,
      referenceId: payment.enrollmentId,
      referenceSubId: paymentId,
      userUid: payment.userUid,
      amountPaise: payment.amountPaise,
      breakdown: breakdownOf(payment, payment.coachId),
      metadata: { coachId: payment.coachId, kind: payment.kind },
      expiresAt,
    },
    { tx, now, id: paymentId },
  );
}

/** Opens the checkout for a prepared plan payment and records the gateway order id. */
async function openPlanCheckout(paymentId, log) {
  const open = await paymentService.openCheckout(paymentId, { log });
  if (open.checkout?.orderId) {
    await plansRepository.updatePayment(paymentId, { razorpayOrderId: open.checkout.orderId });
  }
  return open;
}

/** Plan refund fields for a payments-platform refund record. */
function planRefundFields(refund) {
  const status =
    refund.status === PAYMENT_REFUND_STATUS.PROCESSED
      ? PLAN_REFUND_STATUS.PROCESSED
      : refund.status === PAYMENT_REFUND_STATUS.FAILED
        ? PLAN_REFUND_STATUS.FAILED
        : PLAN_REFUND_STATUS.INITIATED;
  return {
    refundStatus: status,
    refundId: refund.gatewayRefundId ?? refund.refundId,
    refundAmount: fromPaise(refund.amountPaise),
    refundError:
      status === PLAN_REFUND_STATUS.FAILED ? (refund.lastError ?? 'refund failed') : null,
  };
}

/**
 * Refunds `rupees` of a plan payment through the refund engine (retried until the gateway
 * accepts it). A plan payment without a payments record cannot be refunded online: it is
 * marked failed for an admin to settle.
 * @returns {Promise<boolean>} false when the refund failed for good (an admin has to act)
 */
async function refundPlanPayment(payment, rupees, reason, log) {
  if (!(await paymentsRepository.findById(payment.id))) {
    log.error({ planPaymentId: payment.id }, 'Plan payment has no payment record: refund by hand');
    await plansRepository.updatePayment(payment.id, {
      refundStatus: PLAN_REFUND_STATUS.FAILED,
      refundAmount: rupees,
      refundReason: reason,
      refundError: 'No online payment record: refund it in the Razorpay dashboard',
    });
    return false;
  }
  const refund = await refundService.refund(
    payment.id,
    { amountPaise: Math.round(rupees * 100), reason: `Coaching plan: ${reason}` },
    { log },
  );
  const fields = planRefundFields(refund);
  await plansRepository.updatePayment(payment.id, { ...fields, refundReason: reason });
  return fields.refundStatus !== PLAN_REFUND_STATUS.FAILED;
}

/**
 * Inside a transaction (nothing read yet): a payment for plan payment `planPaymentId` arrived.
 * New: the plan starts today. Renewal: the end date moves on. If the place was lost meanwhile
 * (hold expired and taken, or cancelled), the plan payment is marked for a refund.
 * @returns {Promise<{ status: 'activated'|'renewed'|'already'|'refund', payment, enrollment }>}
 */
async function applyPlanPayment(tx, planPaymentId, coachId, razorpayPaymentId, now) {
  await trialsRepository.readCoachLock(coachId, tx);
  const payment = await plansRepository.findPayment(planPaymentId, { tx });
  const week = await readCoachWeek(payment.coachId, { tx });
  const enrollment = week.enrollments.find((e) => e.id === payment.enrollmentId);
  if (payment.status === PLAN_PAYMENT_STATUS.CAPTURED) {
    return { status: 'already', payment, enrollment };
  }

  const today = todayIst(now);
  const captured = { status: PLAN_PAYMENT_STATUS.CAPTURED, razorpayPaymentId, paidAt: now };
  const startNew = () => ({ start: today, end: endDateFor(today, payment.months) });

  let period = null;
  let enrollmentPatch = null;
  if (payment.kind === PAYMENT_KIND.NEW) {
    const waiting = [ENROLLMENT_STATUS.AWAITING_PAYMENT, ENROLLMENT_STATUS.EXPIRED].includes(
      enrollment.status,
    );
    if (waiting && placeStillFree(enrollment, week, now)) {
      period = startNew();
      enrollmentPatch = {
        status: ENROLLMENT_STATUS.ACTIVE,
        startDate: period.start,
        endDate: period.end,
        monthsPaid: payment.months,
        holdExpiresAt: null,
      };
    }
  } else if (enrollment.status === ENROLLMENT_STATUS.ACTIVE) {
    const start =
      enrollment.endDate && enrollment.endDate >= today ? addDays(enrollment.endDate, 1) : today;
    period = { start, end: endDateFor(start, payment.months) };
    enrollmentPatch = {
      endDate: period.end,
      monthsPaid: enrollment.monthsPaid + payment.months,
      renewalReminderFor: null,
    };
  } else if (
    enrollment.status === ENROLLMENT_STATUS.ENDED &&
    placeStillFree(enrollment, week, now)
  ) {
    period = startNew();
    enrollmentPatch = {
      status: ENROLLMENT_STATUS.ACTIVE,
      startDate: period.start,
      endDate: period.end,
      monthsPaid: enrollment.monthsPaid + payment.months,
      renewalReminderFor: null,
      endedAt: null,
    };
  }

  if (period) {
    await plansRepository.updatePayment(
      payment.id,
      { ...captured, periodStart: period.start, periodEnd: period.end, failureReason: null },
      { tx },
    );
    await plansRepository.updateEnrollment(enrollment.id, enrollmentPatch, { tx });
    trialsRepository.touchCoachLock(payment.coachId, tx);
    return {
      status: payment.kind === PAYMENT_KIND.NEW ? 'activated' : 'renewed',
      payment,
      enrollment,
    };
  }

  const refundReason =
    enrollment.status === ENROLLMENT_STATUS.CANCELLED
      ? 'the plan was cancelled before the payment arrived'
      : 'the place was no longer available when the payment arrived';
  await plansRepository.updatePayment(
    payment.id,
    { ...captured, refundReason, transferStatus: TRANSFER_STATUS.NOT_NEEDED },
    { tx },
  );
  if (enrollment.status === ENROLLMENT_STATUS.AWAITING_PAYMENT) {
    await plansRepository.updateEnrollment(
      enrollment.id,
      { status: ENROLLMENT_STATUS.EXPIRED, holdExpiresAt: null, cancelReason: refundReason },
      { tx },
    );
  }
  return { status: 'refund', payment: { ...payment, ...captured, refundReason }, enrollment };
}

/** Cancels an active plan: frees the place, refunds by the quote, takes it from the coach's share. */
async function cancelActive(e, { by, reason, overrideCurrent = null }, log, now) {
  const quote = await quoteFor(e, overrideCurrent, now);
  await runTransaction(async (tx) => {
    await trialsRepository.readCoachLock(e.coachId, tx);
    const current = await plansRepository.findEnrollment(e.id, { tx });
    if (current?.status !== ENROLLMENT_STATUS.ACTIVE) {
      throw new ConflictError('This plan changed meanwhile. Please refresh.');
    }
    await plansRepository.updateEnrollment(
      e.id,
      {
        status: ENROLLMENT_STATUS.CANCELLED,
        cancelledAt: now,
        cancelledBy: by,
        cancelReason: reason,
        cancelSummary: {
          attendancePercent: quote.attendancePercent,
          sessionsHeld: quote.sessionsHeld,
          sessionsAttended: quote.sessionsAttended,
          refundTotal: quote.refundTotal,
        },
      },
      { tx },
    );
    trialsRepository.touchCoachLock(e.coachId, tx);
  });

  let refunded = 0;
  let failed = false;
  for (const r of quote.refunds) {
    const payment = quote.payments.find((p) => p.id === r.paymentId);
    const refundReason =
      r.part === 'future'
        ? 'plan cancelled before this period started'
        : 'plan cancelled (attendance rule)';
    const ok = await refundPlanPayment(payment, r.amount, refundReason, log);
    if (ok) {
      refunded += r.amount;
      await coachPayouts.recoverRefund(payment.id, r.amount, log);
    } else {
      failed = true;
    }
  }
  let refundText;
  if (quote.refundTotal === 0) {
    refundText = `As per the plan rules no refund is due (attendance ${quote.attendancePercent}% this period).`;
  } else if (failed) {
    refundText = `Our team will refund ${rupeeText(quote.refundTotal)} to you.`;
  } else {
    refundText = `${rupeeText(refunded)} will be refunded to your payment method in 5-7 business days.`;
  }
  await planNotifications.cancelled(e, refundText, log);
  log.info({ enrollmentId: e.id, by, refundTotal: quote.refundTotal }, 'Plan cancelled');
}

// ---------------------------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------------------------

/**
 * COACHING_PLAN_PURCHASE=coach (the default): plans are sold by the coach offline after a trial,
 * so the apps only show them. Buying and renewing in the app are refused.
 */
export function assertPlanPurchaseInApp() {
  if (config.payments.coachingPlanPurchase !== 'app') {
    throw new AppError(
      'Plans are bought directly from the coach. Please contact the coach to join a plan.',
      403,
      'PLAN_PURCHASE_DISABLED',
    );
  }
}

export const enrollmentsService = {
  /**
   * Starts buying a plan: checks the seat or slots, creates the Razorpay order and holds the
   * place for BOOKING_HOLD_MINUTES while the customer pays.
   * @param {import('#src/middlewares/auth.js').AuthIdentity} identity
   */
  async enroll(identity, coachId, planId, body, log = logger, now = new Date()) {
    assertPlanPurchaseInApp();
    const coach = await approvedCoach(coachId);
    if (coach.uid && coach.uid === identity.uid)
      throw new BadRequestError("You can't buy your own plan.");
    const plan = await plansRepository.findPlan(planId);
    if (!plan || plan.coachId !== coachId || !plan.active)
      throw new NotFoundError('Plan not found');
    const pricing = quote(plan, body.months, await commissionOf(coachId));

    let homeArea = null;
    let homeAddress = null;
    if (plan.mode === 'home') {
      if (!body.homeArea || !body.homeAddress) {
        throw new BadRequestError('Enter the home area and address for @Home coaching.');
      }
      homeArea = body.homeArea;
      homeAddress = body.homeAddress;
      const covered =
        coach.homeWholeCity || coach.homeAreas.some((a) => slugify(a) === slugify(homeArea));
      if (!covered) {
        throw new BadRequestError(
          `This coach does not come to ${homeArea}. Areas covered: ${coach.homeAreas.join(', ')}.`,
        );
      }
    }

    let schedule = plan.schedule;
    if (plan.format === PLAN_FORMAT.ONE_TO_ONE) {
      schedule = body.slots ?? [];
      if (schedule.length !== plan.sessionsPerWeek) {
        throw new BadRequestError(
          `Pick ${plan.sessionsPerWeek} weekly slot${plan.sessionsPerWeek > 1 ? 's' : ''} (slots).`,
        );
      }
      const problem = slotsProblem(schedule, plan.sessionMinutes);
      if (problem) throw new BadRequestError(problem);
      const outside = schedule.find(
        (s) => !slotFitsAvailability(s, plan.sessionMinutes, coach.availability),
      );
      if (outside) {
        throw new BadRequestError(
          `${outside.day} ${outside.start} is outside the coach's hours. Pick one of the free slots.`,
        );
      }
      schedule = [...schedule].sort((a, b) => WEEKDAYS.indexOf(a.day) - WEEKDAYS.indexOf(b.day));
    }

    const user = await usersRepository.findById(identity.uid);
    const sameStudent = (e) =>
      e.userUid === identity.uid &&
      e.planId === planId &&
      slugify(e.studentName) === slugify(body.studentName);

    const check = (week) => {
      const current = week.plans.find((p) => p.id === planId);
      if (!current?.active) throw new ConflictError('This plan is no longer available.');
      if (week.enrollments.some((e) => sameStudent(e) && holdsPlace(e, now))) {
        throw new ConflictError(
          `${body.studentName} already has this plan. Renew it from My plans.`,
        );
      }
      if (current.format === PLAN_FORMAT.GROUP) {
        if (seatsTaken(current, week.enrollments, now) >= current.capacity) {
          throw new ConflictError('This batch is full.');
        }
        return;
      }
      const commitments = commitmentsOf(week.plans, week.enrollments, now);
      for (const slot of schedule)
        assertSlotFree(slot, current.sessionMinutes, commitments, oneOffTimes(week, now));
    };
    check(await readCoachWeek(coachId));

    const enrollmentId = plansRepository.newEnrollmentId();
    const paymentId = plansRepository.newPaymentId();
    const holdExpiresAt = addMinutes(now, config.payments.holdMinutes);

    const enrollment = {
      coachId,
      coachName: coach.name,
      coachPhone: coach.phone ?? null,
      planId,
      planName: plan.name,
      sportId: plan.sportId,
      format: plan.format,
      mode: plan.mode,
      venue: plan.venue ?? null,
      homeArea,
      homeAddress,
      schedule,
      sessionsPerWeek: plan.sessionsPerWeek,
      sessionMinutes: plan.sessionMinutes,
      userUid: identity.uid,
      customerName: user?.name || 'Customer',
      customerPhone: user?.phone || identity.phoneNumber || null,
      forWhom: body.forWhom,
      studentName: body.studentName,
      studentAge: body.studentAge,
      skillLevel: body.skillLevel,
      status: ENROLLMENT_STATUS.AWAITING_PAYMENT,
      startDate: null,
      endDate: null,
      monthsPaid: 0,
      holdExpiresAt,
      renewalReminderFor: null,
      cancelReason: null,
      cancelledAt: null,
      cancelledBy: null,
      cancelSummary: null,
      endedAt: null,
    };
    const payment = {
      enrollmentId,
      coachId,
      planId,
      userUid: identity.uid,
      kind: PAYMENT_KIND.NEW,
      razorpayOrderId: null,
      ...newPaymentFields(pricing),
    };

    // The enrollment, its plan payment and the platform payment are written together.
    await runTransaction(async (tx) => {
      await trialsRepository.readCoachLock(coachId, tx);
      check(await readCoachWeek(coachId, { tx }));
      await plansRepository.createEnrollment(enrollmentId, enrollment, { tx });
      await preparePlanPayment(tx, paymentId, payment, holdExpiresAt, now);
      trialsRepository.touchCoachLock(coachId, tx);
    });
    // A gateway failure marks the payment failed and the enrollment expired (place freed), 502.
    const open = await openPlanCheckout(paymentId, log);

    log.info(
      { enrollmentId, planId, coachId, amountPaise: pricing.amountPaise },
      'Plan enrollment started',
    );
    return {
      enrollment: enrollmentViews.customer(
        { id: enrollmentId, ...enrollment, createdAt: now },
        [],
        now,
      ),
      payment: checkout(open, { id: paymentId, ...payment }, holdExpiresAt),
    };
  },

  // ---------------------------------------------------------------- customer

  async listMine(uid, now = new Date()) {
    const enrollments = (await plansRepository.listEnrollmentsByUser(uid)).filter(
      (e) => e.status !== ENROLLMENT_STATUS.EXPIRED || e.cancelReason,
    );
    const views = [];
    for (const e of enrollments.reverse()) {
      views.push(
        enrollmentViews.customer(e, await plansRepository.listPaymentsByEnrollment(e.id), now),
      );
    }
    return views;
  },

  async getMine(uid, id, now = new Date()) {
    const e = await ownEnrollment(uid, id);
    return enrollmentViews.customer(e, await plansRepository.listPaymentsByEnrollment(e.id), now);
  },

  /** Pays for the next period of an active plan (current price and commission). */
  async renew(uid, id, { months }, log = logger, now = new Date()) {
    assertPlanPurchaseInApp();
    const e = await ownEnrollment(uid, id);
    if (e.status !== ENROLLMENT_STATUS.ACTIVE)
      throw new ConflictError('Only an active plan can be renewed.');
    const plan = await plansRepository.findPlan(e.planId);
    if (!plan?.active)
      throw new ConflictError('The coach no longer offers this plan. Pick another plan.');
    const pricing = quote(plan, months, await commissionOf(e.coachId));
    const paymentId = plansRepository.newPaymentId();
    const payment = {
      enrollmentId: e.id,
      coachId: e.coachId,
      planId: e.planId,
      userUid: uid,
      kind: PAYMENT_KIND.RENEWAL,
      razorpayOrderId: null,
      ...newPaymentFields(pricing),
    };
    await runTransaction((tx) =>
      preparePlanPayment(tx, paymentId, payment, new Date(now.getTime() + STALE_RENEWAL_MS), now),
    );
    const open = await openPlanCheckout(paymentId, log);
    log.info({ enrollmentId: e.id, months }, 'Plan renewal started');
    return {
      enrollment: await this.getMine(uid, id, now),
      payment: checkout(open, { id: paymentId, ...payment }, null),
    };
  },

  /** Cancels a plan that was not paid yet (frees the place). */
  async cancelUnpaid(uid, id, now = new Date()) {
    const e = await ownEnrollment(uid, id);
    if (e.status !== ENROLLMENT_STATUS.AWAITING_PAYMENT) {
      throw new ConflictError('Only a plan waiting for payment can be cancelled here.');
    }
    await plansRepository.updateEnrollment(e.id, {
      status: ENROLLMENT_STATUS.CANCELLED,
      holdExpiresAt: null,
      cancelReason: 'Cancelled before payment',
      cancelledAt: now,
      cancelledBy: CANCELLED_BY.CUSTOMER,
    });
    for (const p of await plansRepository.listPaymentsByEnrollment(e.id)) {
      if (p.status === PLAN_PAYMENT_STATUS.PENDING) {
        await plansRepository.updatePayment(p.id, { status: PLAN_PAYMENT_STATUS.EXPIRED });
      }
    }
    return this.getMine(uid, id, now);
  },

  /** The customer's sessions for a plan, with attendance stats and make-ups owed. */
  async sessionsOf(uid, id, now = new Date()) {
    return sessionsService.listForEnrollment(await ownEnrollment(uid, id), now);
  },

  async adminSessionsOf(id, now = new Date()) {
    const e = await plansRepository.findEnrollment(id);
    if (!e) throw new NotFoundError('Enrollment not found');
    return sessionsService.listForEnrollment(e, now);
  },

  /** What cancelling an active plan now would refund (attendance rule; nothing is changed). */
  async cancelPreview(uid, id, now = new Date()) {
    const e = await ownEnrollment(uid, id);
    if (e.status !== ENROLLMENT_STATUS.ACTIVE) {
      throw new ConflictError('Only an active plan can be cancelled.');
    }
    return quoteView(await quoteFor(e, null, now));
  },

  /**
   * Customer cancels. Waiting for payment: the place is freed. Active: cancelled now (the seat
   * or slots are freed), refund by the attendance rule, periods paid ahead refunded in full.
   */
  async cancel(uid, id, log = logger, now = new Date()) {
    const e = await ownEnrollment(uid, id);
    if (e.status === ENROLLMENT_STATUS.AWAITING_PAYMENT) return this.cancelUnpaid(uid, id, now);
    if (e.status !== ENROLLMENT_STATUS.ACTIVE) {
      throw new ConflictError(`This plan is already ${e.status}.`);
    }
    await cancelActive(
      e,
      { by: CANCELLED_BY.CUSTOMER, reason: 'Cancelled by the customer' },
      log,
      now,
    );
    return this.getMine(uid, id, now);
  },

  /** Admin cancels; `refundAmount` (rupees) overrides the attendance rule for the current period. */
  async adminCancel(id, { reason, refundAmount }, log = logger, now = new Date()) {
    const e = await plansRepository.findEnrollment(id);
    if (!e) throw new NotFoundError('Enrollment not found');
    if (e.status === ENROLLMENT_STATUS.AWAITING_PAYMENT) {
      await plansRepository.updateEnrollment(e.id, {
        status: ENROLLMENT_STATUS.CANCELLED,
        holdExpiresAt: null,
        cancelReason: reason,
        cancelledAt: now,
        cancelledBy: CANCELLED_BY.ADMIN,
      });
    } else if (e.status === ENROLLMENT_STATUS.ACTIVE) {
      await cancelActive(
        e,
        { by: CANCELLED_BY.ADMIN, reason, overrideCurrent: refundAmount ?? null },
        log,
        now,
      );
    } else {
      throw new ConflictError(`This plan is already ${e.status}.`);
    }
    return this.adminGet(id, now);
  },

  /** Admin retries a failed refund (refund engine), or records one made outside Razorpay. */
  async adminRetryRefund(planPaymentId, { offline = false }, log = logger) {
    const payment = await plansRepository.findPayment(planPaymentId);
    if (!payment) throw new NotFoundError('Payment not found');
    if (payment.refundStatus !== PLAN_REFUND_STATUS.FAILED) {
      throw new ConflictError('This payment has no failed refund.');
    }
    const amount = payment.refundAmount ?? payment.total;
    if (offline) {
      await plansRepository.updatePayment(payment.id, {
        refundStatus: PLAN_REFUND_STATUS.PROCESSED,
        refundError: 'Refunded outside Razorpay (recorded by an admin)',
      });
    } else {
      const ok = await refundPlanPayment(
        payment,
        amount,
        payment.refundReason ?? 'refund by admin',
        log,
      );
      if (!ok) {
        throw new BadGatewayError(
          'Razorpay refund failed. Try again, or refund in the dashboard and record it offline.',
        );
      }
    }
    if (!payment.reversalStatus && payment.transferStatus !== TRANSFER_STATUS.NOT_NEEDED) {
      await coachPayouts.recoverRefund(payment.id, Math.floor(amount), log);
    }
    return adminPayment(await plansRepository.findPayment(planPaymentId));
  },

  // ---------------------------------------------------------------- coach

  /** The coach's students. @param {'active' | 'ended' | undefined} status */
  async listForCoach(uid, status, now = new Date()) {
    const coach = await coachesRepository.findByUid(uid);
    if (!coach) throw new NotFoundError('No coach profile for this account');
    const wanted = status === 'ended' ? [ENROLLMENT_STATUS.ENDED] : [ENROLLMENT_STATUS.ACTIVE];
    return (await plansRepository.listEnrollmentsByCoach(coach.id))
      .filter((e) => wanted.includes(e.status))
      .map((e) => enrollmentViews.coach(e, now));
  },

  // ---------------------------------------------------------------- admin

  async adminList({ coachId, status } = {}, now = new Date()) {
    const all = coachId
      ? await plansRepository.listEnrollmentsByCoach(coachId)
      : status
        ? await plansRepository.listEnrollmentsByStatus(status)
        : await plansRepository.listAllEnrollments();
    return all
      .filter((e) => !status || e.status === status)
      .reverse()
      .map((e) => enrollmentViews.admin(e, [], now));
  },

  async adminGet(id, now = new Date()) {
    const e = await plansRepository.findEnrollment(id);
    if (!e) throw new NotFoundError('Enrollment not found');
    return enrollmentViews.admin(e, await plansRepository.listPaymentsByEnrollment(id), now);
  },

  async adminPayments({ coachId, status, transfer } = {}) {
    const all = coachId
      ? await plansRepository.listPaymentsByCoach(coachId)
      : transfer
        ? await plansRepository.listPaymentsByTransferStatus(transfer)
        : status
          ? await plansRepository.listPaymentsByStatus(status)
          : await plansRepository.listAllPayments();
    return all
      .filter((p) => !status || p.status === status)
      .filter((p) => !transfer || p.transferStatus === transfer)
      .reverse()
      .map(adminPayment);
  },

  getSettings: () => plansRepository.getSettings(),

  async updateSettings(patch) {
    await plansRepository.saveSettings({ ...(await plansRepository.getSettings()), ...patch });
    return plansRepository.getSettings();
  },

  // ---------------------------------------------------------------- jobs

  /**
   * Run every ~15 minutes: releases unpaid holds, ends finished plans, sends renewal reminders.
   */
  async runDueJobs({ now = new Date(), log = logger } = {}) {
    const today = todayIst(now);
    const settings = await plansRepository.getSettings();

    let expired = 0;
    for (const e of await plansRepository.listEnrollmentsByStatus(
      ENROLLMENT_STATUS.AWAITING_PAYMENT,
    )) {
      if (e.holdExpiresAt && e.holdExpiresAt <= now) {
        await plansRepository.updateEnrollment(e.id, { status: ENROLLMENT_STATUS.EXPIRED });
        for (const p of await plansRepository.listPaymentsByEnrollment(e.id)) {
          if (p.status === PLAN_PAYMENT_STATUS.PENDING) {
            await plansRepository.updatePayment(p.id, { status: PLAN_PAYMENT_STATUS.EXPIRED });
          }
        }
        expired += 1;
      }
    }
    for (const p of await plansRepository.listPaymentsByStatus(PLAN_PAYMENT_STATUS.PENDING)) {
      if (
        p.kind === PAYMENT_KIND.RENEWAL &&
        now - (p.createdAt?.getTime() ?? now) > STALE_RENEWAL_MS
      ) {
        await plansRepository.updatePayment(p.id, { status: PLAN_PAYMENT_STATUS.EXPIRED });
      }
    }

    let ended = 0;
    let reminded = 0;
    for (const e of await plansRepository.listEnrollmentsByStatus(ENROLLMENT_STATUS.ACTIVE)) {
      if (e.endDate && e.endDate < today) {
        await plansRepository.updateEnrollment(e.id, {
          status: ENROLLMENT_STATUS.ENDED,
          endedAt: now,
        });
        ended += 1;
        continue;
      }
      const daysLeft = e.endDate ? daysBetween(today, e.endDate) : null;
      if (
        daysLeft !== null &&
        daysLeft <= settings.renewalReminderDays &&
        e.renewalReminderFor !== e.endDate
      ) {
        await planNotifications.renewalReminder(e, log);
        await plansRepository.updateEnrollment(e.id, { renewalReminderFor: e.endDate });
        reminded += 1;
      }
    }

    return { holdsExpired: expired, plansEnded: ended, renewalReminders: reminded };
  },
};

// ---------------------------------------------------------------------------------------------
// Payments platform: purpose coaching_plan (payment id = plan payment id)
// ---------------------------------------------------------------------------------------------

registerPurpose(PAYMENT_PURPOSE.COACHING_PLAN, {
  /** In the capture transaction: starts or extends the plan, or rejects (refunded in full). */
  async fulfil(payment, { tx, gatewayPayment, now }) {
    const coachId = payment.metadata?.coachId;
    const outcome = await applyPlanPayment(tx, payment.id, coachId, gatewayPayment.id, now);
    if (outcome.status === 'refund') return { reject: outcome.payment.refundReason };
    return {
      ok: true,
      result: { enrollmentId: outcome.enrollment.id, planPaymentId: payment.id },
    };
  },

  async onFulfilled(payment, result, log) {
    await afterPaid(result.enrollmentId, payment.id, log);
    log.info({ enrollmentId: result.enrollmentId }, 'Plan payment confirmed');
  },

  async onRejected(payment, _reason, log) {
    const [planPayment, enrollment] = await Promise.all([
      plansRepository.findPayment(payment.id),
      plansRepository.findEnrollment(payment.referenceId),
    ]);
    if (planPayment && enrollment) {
      await planNotifications.refunded(
        enrollment,
        { ...planPayment, refundAmount: planPayment.total },
        log,
      );
    }
  },

  /** Never paid: the plan payment expires, a new enrollment frees its place. */
  async onExpired(payment) {
    const planPayment = await plansRepository.findPayment(payment.id);
    if (planPayment?.status === PLAN_PAYMENT_STATUS.PENDING) {
      await plansRepository.updatePayment(payment.id, { status: PLAN_PAYMENT_STATUS.EXPIRED });
    }
    const enrollment = await plansRepository.findEnrollment(payment.referenceId);
    if (enrollment?.status === ENROLLMENT_STATUS.AWAITING_PAYMENT) {
      await plansRepository.updateEnrollment(enrollment.id, {
        status: ENROLLMENT_STATUS.EXPIRED,
      });
    }
  },

  async onFailed(payment, attempt, log) {
    const planPayment = await plansRepository.findPayment(payment.id);
    if (!planPayment || planPayment.status === PLAN_PAYMENT_STATUS.CAPTURED) return;
    await plansRepository.updatePayment(payment.id, {
      failureReason: String(attempt.reason || 'Payment failed').slice(0, 300),
      failedPaymentIds: [...planPayment.failedPaymentIds, attempt.gatewayPaymentId].slice(-20),
    });
    const enrollment = await plansRepository.findEnrollment(planPayment.enrollmentId);
    await planNotifications.paymentFailed(enrollment, planPayment, log);
  },

  /** Keeps the plan payment's refund fields in step with the refund engine. */
  async onRefundUpdated(payment, refund) {
    const planPayment = await plansRepository.findPayment(payment.id);
    if (!planPayment) return;
    const fields = planRefundFields(refund);
    if (
      planPayment.refundStatus === PLAN_REFUND_STATUS.PROCESSED &&
      fields.refundStatus !== PLAN_REFUND_STATUS.PROCESSED
    ) {
      return;
    }
    await plansRepository.updatePayment(payment.id, fields);
  },

  async getResult(payment) {
    return { enrollmentId: payment.referenceId, planPaymentId: payment.id };
  },
});
