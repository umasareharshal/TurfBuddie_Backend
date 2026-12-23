/**
 * The coach's ledger: every booking that earned the coach money or a lead (trials, paid and
 * free, and captured plan payments), grouped by India day or month, with earnings totals.
 * Pure functions (no Firestore, no clock: callers pass `now`).
 *
 * It completes, without replacing, the endpoints that already exist:
 *   GET /api/coaches/me/trial-ledger   trials only, one flat statement (trial-ledger.js)
 *   GET /api/coaches/me/payout         the commission settings (coach-payouts.js)
 *   GET /api/coaches/me                the profile (coaches.service.js)
 * Trial lines are the trial ledger's own `ledgerLine` (same commission / refund maths).
 *
 * Plan payment money (rupees; see plan.model.js and coach-payouts.js):
 *   amount           what the customer paid (plan price + platform fee)
 *   commission       TurfBuddie's commission (never returned on a refund: client rule)
 *   coachShare       owed to the coach; a refund before payout already reduced it
 *   coachEarning     coachShare, less a refund to recover by hand (coach already paid)
 *   payout           owed (not paid yet) | paid_offline | not_needed
 */
import { toIst } from './trial-time.js';
import { PLAN_PAYMENT_STATUS, REVERSAL_STATUS, TRANSFER_STATUS } from './plan.model.js';
import { isLead, ledgerLine } from './trial-ledger.js';

export const LEDGER_GROUP = Object.freeze({ DAY: 'day', MONTH: 'month' });
export const LEDGER_TYPE = Object.freeze({ ALL: 'all', TRIAL: 'trial', PLAN: 'plan' });

const round2 = (n) => Math.round(n * 100) / 100;
const num = (v) => (Number.isFinite(v) ? v : 0);
const iso = (d) => (d ? d.toISOString() : null);

const PAYOUT = {
  [TRANSFER_STATUS.NONE]: 'owed',
  [TRANSFER_STATUS.PAID_OFFLINE]: 'paid_offline',
  [TRANSFER_STATUS.NOT_NEEDED]: 'not_needed',
};

/** One trial lead as a ledger entry. */
export function trialEntry(trial) {
  const line = ledgerLine(trial);
  return {
    type: LEDGER_TYPE.TRIAL,
    id: trial.id,
    at: line.bookedAt,
    sessionAt: line.start,
    status: line.status,
    customerName: line.customerName ?? null,
    studentName: line.studentName ?? null,
    title: line.type === 'paid' ? 'Paid trial' : 'Free trial',
    amount: line.price,
    commission: line.commission,
    coachShare: line.coachShare,
    refund: line.refund,
    coachEarning: line.coachEarning,
    platformEarning: line.platformEarning,
    payout: null, // trial shares are settled with the admin outside the app
    details: { trialType: line.type, commissionPercent: line.commissionPercent },
  };
}

/** One captured plan payment as a ledger entry. */
export function planEntry(payment, enrollment = null) {
  const amount = num(payment.total);
  const commission = num(payment.commission);
  const platformFee = num(payment.platformFee);
  const coachShare = num(payment.coachShare);
  const refunded = ['processed', 'initiated'].includes(payment.refundStatus)
    ? num(payment.refundAmount)
    : 0;
  const toRecover =
    payment.reversalStatus === REVERSAL_STATUS.MANUAL ? num(payment.reversalAmount) : 0;
  const fromCoach = payment.reversalStatus ? num(payment.reversalAmount) : 0;
  return {
    type: LEDGER_TYPE.PLAN,
    id: payment.id,
    at: iso(payment.paidAt ?? payment.createdAt),
    sessionAt: null,
    status: payment.status,
    customerName: enrollment?.customerName ?? null,
    studentName: enrollment?.studentName ?? null,
    title: `${payment.kind === 'renewal' ? 'Plan renewal' : 'New student'}${
      payment.months ? ` · ${payment.months} month${payment.months > 1 ? 's' : ''}` : ''
    }`,
    amount,
    commission,
    coachShare,
    refund: {
      status: payment.refundStatus ?? 'none',
      amount: refunded,
      reversal: payment.reversalStatus ?? null,
      reversalAmount: payment.reversalStatus ? num(payment.reversalAmount) : 0,
    },
    coachEarning: round2(coachShare - toRecover),
    // Commission + platform fee, less any refund the coach's share could not cover.
    platformEarning: round2(commission + platformFee - Math.max(0, refunded - fromCoach)),
    payout: {
      status: PAYOUT[payment.transferStatus] ?? 'owed',
      at: iso(payment.transferAt),
    },
    details: {
      enrollmentId: payment.enrollmentId,
      planId: payment.planId,
      planName: enrollment?.planName ?? null,
      kind: payment.kind,
      months: payment.months,
      planPrice: num(payment.planPrice),
      platformFee,
      periodStart: payment.periodStart ?? null,
      periodEnd: payment.periodEnd ?? null,
    },
  };
}

/** India day ("YYYY-MM-DD") or month ("YYYY-MM") of an entry. */
export const periodKey = (at, groupBy) => {
  const day = toIst(new Date(at)).date;
  return groupBy === LEDGER_GROUP.MONTH ? day.slice(0, 7) : day;
};

/** Totals of a list of entries. */
export function ledgerTotals(entries) {
  const trials = entries.filter((e) => e.type === LEDGER_TYPE.TRIAL);
  const plans = entries.filter((e) => e.type === LEDGER_TYPE.PLAN);
  const sum = (list, pick) => round2(list.reduce((s, e) => s + pick(e), 0));
  return {
    bookings: entries.length,
    trials: {
      leads: trials.length,
      paid: trials.filter((e) => e.details.trialType === 'paid').length,
      free: trials.filter((e) => e.details.trialType === 'free').length,
      completed: trials.filter((e) => e.status === 'completed').length,
      cancelled: trials.filter((e) => e.status === 'cancelled').length,
    },
    plans: {
      payments: plans.length,
      newStudents: plans.filter((e) => e.details.kind !== 'renewal').length,
      renewals: plans.filter((e) => e.details.kind === 'renewal').length,
    },
    money: {
      collected: sum(entries, (e) => e.amount),
      refunded: sum(entries, (e) => e.refund.amount),
      platformCommission: sum(entries, (e) => e.platformEarning),
      coachEarning: sum(entries, (e) => e.coachEarning),
      trialEarning: sum(trials, (e) => e.coachEarning),
      planEarning: sum(plans, (e) => e.coachEarning),
      // Plan shares only (trial shares are settled outside the app).
      paidOut: sum(
        plans.filter((e) => e.payout.status === 'paid_offline'),
        (e) => e.coachEarning,
      ),
      owed: sum(
        plans.filter((e) => e.payout.status === 'owed'),
        (e) => e.coachEarning,
      ),
    },
  };
}

/** Default range: this month (day view) or the last 12 months (month view), India time. */
export function defaultRange(groupBy, now = new Date()) {
  const today = toIst(now).date;
  if (groupBy === LEDGER_GROUP.MONTH) {
    const [y, m] = today.split('-').map(Number);
    const start = new Date(Date.UTC(y, m - 12, 1)).toISOString().slice(0, 10);
    return { from: start, to: today };
  }
  return { from: `${today.slice(0, 8)}01`, to: today };
}

/**
 * The ledger: entries in [from, to] (India dates, inclusive), grouped and paginated by period,
 * newest first.
 * @param {{ trials: object[], payments: object[], enrollments: object[] }} data
 * @param {{ groupBy: string, type: string, from?: string, to?: string, limit: number,
 *           cursor: number, entries: boolean }} query
 */
export function buildCoachLedger({ trials, payments, enrollments }, query, now = new Date()) {
  const range = query.from || query.to ? query : { ...query, ...defaultRange(query.groupBy, now) };
  const { from, to } = { from: range.from ?? null, to: range.to ?? null };
  const byEnrollment = new Map(enrollments.map((e) => [e.id, e]));
  const wantTrials = query.type !== LEDGER_TYPE.PLAN;
  const wantPlans = query.type !== LEDGER_TYPE.TRIAL;

  const entries = [
    ...(wantTrials ? trials.filter(isLead).map(trialEntry) : []),
    ...(wantPlans
      ? payments
          .filter((p) => p.status === PLAN_PAYMENT_STATUS.CAPTURED)
          .map((p) => planEntry(p, byEnrollment.get(p.enrollmentId)))
      : []),
  ]
    .filter((e) => e.at)
    .filter((e) => {
      const day = periodKey(e.at, LEDGER_GROUP.DAY);
      return (!from || day >= from) && (!to || day <= to);
    })
    .sort((a, b) => b.at.localeCompare(a.at));

  const groups = new Map();
  for (const e of entries) {
    const key = periodKey(e.at, query.groupBy);
    const list = groups.get(key) ?? [];
    list.push(e);
    groups.set(key, list);
  }
  const periods = [...groups.entries()]
    .sort(([a], [b]) => b.localeCompare(a))
    .map(([period, list]) => ({
      period,
      ...ledgerTotals(list),
      ...(query.entries !== false && { entries: list }),
    }));

  const page = periods.slice(query.cursor, query.cursor + query.limit);
  const next = query.cursor + query.limit;
  return {
    groupBy: query.groupBy,
    type: query.type,
    range: { from, to },
    totals: ledgerTotals(entries),
    periods: page,
    page: {
      limit: query.limit,
      cursor: query.cursor,
      total: periods.length,
      hasMore: next < periods.length,
      nextCursor: next < periods.length ? next : null,
    },
  };
}
