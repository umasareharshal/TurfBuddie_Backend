/**
 * Sessions of coaching plans (chunk 3b). Pure functions, no I/O.
 *
 * Regular sessions are generated from the weekly schedules (a group batch: one session for all
 * its students that day; one-to-one: one per student slot) and overlaid with what the coach
 * stored (attendance, missed). Make-ups exist only as stored sessions.
 */
import { addDays, daysBetween, todayIst } from './plan-pricing.js';
import { ATTENDANCE, SESSION_KIND, SESSION_STATUS } from './session.model.js';
import { addMinutes, fromIst, toIst } from './trial-time.js';

const hhmm = (start) => start.replace(':', '');

export const groupSessionId = (planId, date, start) => `g_${planId}_${date}_${hhmm(start)}`;
export const oneToOneSessionId = (enrollmentId, date, start) =>
  `o_${enrollmentId}_${date}_${hhmm(start)}`;

/** { type: 'g' | 'o' | 'm', ref, date, start } or null for an id that can't exist. */
export function parseSessionId(id) {
  if (/^m_[A-Za-z0-9]{10,40}$/.test(id)) return { type: 'm', ref: null, date: null, start: null };
  const m = /^([go])_([A-Za-z0-9]{10,40})_(\d{4}-\d{2}-\d{2})_([01]\d|2[0-3])([0-5]\d)$/.exec(id);
  if (!m) return null;
  return { type: m[1], ref: m[2], date: m[3], start: `${m[4]}:${m[5]}` };
}

export const weekdayOf = (date) => toIst(fromIst(date, '12:00')).day;

/** India dates from `from` to `to`, inclusive. */
export function datesBetween(from, to) {
  const out = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
  return out;
}

/** Last India date a student had sessions: the end date, or the day before cancelling. */
export function lastSessionDate(e) {
  if (!e.startDate) return null;
  if (e.status === 'cancelled') {
    if (!e.cancelledAt) return null;
    const last = addDays(todayIst(e.cancelledAt), -1);
    return e.endDate && e.endDate < last ? e.endDate : last;
  }
  if (e.status === 'active' || e.status === 'ended') return e.endDate;
  return null;
}

const attends = (e, date) => {
  const last = lastSessionDate(e);
  return Boolean(e.startDate && last && e.startDate <= date && date <= last);
};

/**
 * Regular sessions between two India dates.
 * @returns {{ id, kind, planId, planName, format, date, start, minutes, enrollmentIds }[]}
 */
export function regularSessions({ plans, enrollments, from, to }) {
  const out = [];
  const dates = datesBetween(from, to);
  for (const plan of plans.filter((p) => p.format === 'group')) {
    const students = enrollments.filter((e) => e.planId === plan.id);
    if (!students.length) continue;
    for (const date of dates) {
      const day = weekdayOf(date);
      for (const slot of plan.schedule.filter((s) => s.day === day)) {
        const ids = students.filter((e) => attends(e, date)).map((e) => e.id);
        if (!ids.length) continue;
        out.push({
          id: groupSessionId(plan.id, date, slot.start),
          kind: SESSION_KIND.REGULAR,
          planId: plan.id,
          planName: plan.name,
          format: 'group',
          date,
          start: slot.start,
          minutes: plan.sessionMinutes,
          enrollmentIds: ids,
        });
      }
    }
  }
  for (const e of enrollments.filter((x) => x.format === 'one_to_one' && x.startDate)) {
    for (const date of dates) {
      if (!attends(e, date)) continue;
      const day = weekdayOf(date);
      for (const slot of e.schedule.filter((s) => s.day === day)) {
        out.push({
          id: oneToOneSessionId(e.id, date, slot.start),
          kind: SESSION_KIND.REGULAR,
          planId: e.planId,
          planName: e.planName,
          format: 'one_to_one',
          date,
          start: slot.start,
          minutes: e.sessionMinutes,
          enrollmentIds: [e.id],
        });
      }
    }
  }
  return out;
}

const when = (s) => `${s.date} ${s.start}`;

/**
 * Generated sessions overlaid with the stored ones, plus stored make-ups in the range.
 * Unstored sessions are `upcoming` (not started) or `unmarked` (started, not marked yet).
 */
export function mergeSessions(generated, stored, { from, to, now }) {
  const byId = new Map(stored.map((s) => [s.id, s]));
  const startOf = (s) => fromIst(s.date, s.start);
  const merged = generated.map((g) => {
    const s = byId.get(g.id);
    if (!s) {
      return {
        ...g,
        status: startOf(g) > now ? 'upcoming' : 'unmarked',
        attendance: {},
        reason: null,
        makeupFor: null,
      };
    }
    return {
      ...g,
      // Students stored when the coach marked it stay (a later cancellation keeps the history).
      enrollmentIds: [...new Set([...s.enrollmentIds, ...g.enrollmentIds])],
      status: s.status,
      attendance: s.attendance ?? {},
      reason: s.reason ?? null,
      makeupFor: null,
    };
  });
  for (const s of stored) {
    if (s.kind !== SESSION_KIND.MAKEUP || s.date < from || s.date > to) continue;
    merged.push({
      id: s.id,
      kind: SESSION_KIND.MAKEUP,
      planId: s.planId,
      planName: null,
      format: s.format,
      date: s.date,
      start: s.start,
      minutes: s.minutes,
      enrollmentIds: s.enrollmentIds,
      status: s.status,
      attendance: s.attendance ?? {},
      reason: s.reason ?? null,
      makeupFor: s.makeupFor ?? null,
    });
  }
  return merged.sort((a, b) => when(a).localeCompare(when(b)));
}

/**
 * A student's numbers. `held` / `attended` count sessions the coach marked held (make-ups
 * included) between `from` and `to`; make-ups owed count over the whole plan.
 */
export function studentStats(enrollmentId, sessions, { from, to }) {
  let held = 0;
  let attended = 0;
  let missedByCoach = 0;
  let makeups = 0;
  for (const s of sessions) {
    if (!s.enrollmentIds.includes(enrollmentId)) continue;
    if (s.kind === SESSION_KIND.REGULAR && s.status === SESSION_STATUS.COACH_MISSED) {
      missedByCoach += 1;
    }
    if (
      s.kind === SESSION_KIND.MAKEUP &&
      [SESSION_STATUS.SCHEDULED, SESSION_STATUS.HELD].includes(s.status)
    ) {
      makeups += 1;
    }
    const mark = s.attendance?.[enrollmentId];
    if (
      s.status === SESSION_STATUS.HELD &&
      mark &&
      (!from || s.date >= from) &&
      (!to || s.date <= to)
    ) {
      held += 1;
      if (mark === ATTENDANCE.PRESENT) attended += 1;
    }
  }
  return {
    sessionsHeld: held,
    sessionsAttended: attended,
    attendancePercent: held ? Math.round((attended * 100) / held) : 0,
    missedByCoach,
    makeupsScheduled: makeups,
    makeupsOwed: Math.max(0, missedByCoach - makeups),
  };
}

/**
 * What a customer gets back when cancelling an active plan (client rule): no refund, except
 * `cancelRefundPercent` of one month's price of the current period when attendance in that
 * period is below `cancelAttendanceBelowPercent`. Periods paid ahead that have not started are
 * refunded in full (the coach's price). The platform fee is never refunded.
 * @param {{ payments: object[], today: string, stats: ReturnType<typeof studentStats>,
 *           settings: { cancelRefundPercent: number, cancelAttendanceBelowPercent: number },
 *           overrideCurrent?: number | null }} p
 */
export function cancellationQuote({ payments, today, stats, settings, overrideCurrent = null }) {
  const paid = payments.filter((p) => p.status === 'captured' && !p.refundStatus && p.periodStart);
  const current = paid.find((p) => p.periodStart <= today && today <= p.periodEnd) ?? null;
  const future = paid.filter((p) => p.periodStart > today);
  const eligible = stats.attendancePercent < settings.cancelAttendanceBelowPercent;
  const monthly = current ? Math.round(current.planPrice / current.months) : 0;
  const ruleAmount = eligible ? Math.round((monthly * settings.cancelRefundPercent) / 100) : 0;
  const currentAmount =
    overrideCurrent === null ? ruleAmount : Math.min(overrideCurrent, current?.planPrice ?? 0);
  const refunds = [];
  if (current && currentAmount > 0) {
    refunds.push({ paymentId: current.id, amount: currentAmount, part: 'current' });
  }
  for (const p of future) refunds.push({ paymentId: p.id, amount: p.planPrice, part: 'future' });
  return {
    ...stats,
    rule: {
      refundPercent: settings.cancelRefundPercent,
      attendanceBelowPercent: settings.cancelAttendanceBelowPercent,
      eligible,
    },
    currentPeriod: current
      ? { start: current.periodStart, end: current.periodEnd, monthlyPrice: monthly }
      : null,
    refunds,
    refundTotal: refunds.reduce((sum, r) => sum + r.amount, 0),
  };
}

/** Whether attendance can still be marked or changed for a session (it started, and recently). */
export function markable(session, now, editDays) {
  const start = fromIst(session.date, session.start);
  if (start > now) return 'not_started';
  if (daysBetween(session.date, todayIst(now)) > editDays) return 'too_old';
  return null;
}

/** A session's start and end instants. */
export const sessionInterval = (s) => {
  const start = fromIst(s.date, s.start);
  return { start, end: addMinutes(start, s.minutes) };
};
