/**
 * Plan sessions (chunk 3b): the coach's sessions, attendance, "I can't make it", leave and
 * make-up sessions; the student's session history.
 *
 * Rules agreed with the client:
 *   - The coach marks each student present or absent after a session (until
 *     `attendanceEditDays` later). Attendance decides the refund when a customer cancels.
 *   - When the coach misses a session or goes on leave, every student of it is owed an extra
 *     session later: the coach schedules a make-up (date and time) for the missed session.
 */
import { runTransaction } from '#src/core/db/transaction.js';
import { BadRequestError, ConflictError, NotFoundError } from '#src/core/errors/index.js';
import { logger } from '#src/core/logger.js';

import { coachesRepository } from './coaches.repository.js';
import { ENROLLMENT_STATUS } from './plan.model.js';
import { planNotifications } from './plan-notifications.js';
import { addDays, todayIst } from './plan-pricing.js';
import { commitmentIntervals } from './plan-schedule.js';
import {
  datesBetween,
  lastSessionDate,
  markable,
  mergeSessions,
  parseSessionId,
  regularSessions,
  sessionInterval,
  studentStats,
} from './plan-sessions.js';
import { plansRepository } from './plans.repository.js';
import { commitmentsOf, readCoachWeek, upcomingMakeups, upcomingTrials } from './plans.service.js';
import { SESSION_KIND, SESSION_STATUS } from './session.model.js';
import { sessionsRepository } from './sessions.repository.js';
import { addMinutes, formatIst, fromIst, overlaps } from './trial-time.js';
import { trialsRepository } from './trials.repository.js';

const MAX_RANGE_DAYS = 62;
const MAX_LEAVE_DAYS = 31;

const sessionWhen = (s) => formatIst(fromIst(s.date, s.start));

async function coachOf(uid) {
  const coach = await coachesRepository.findByUid(uid);
  if (!coach) throw new NotFoundError('No coach profile for this account');
  return coach;
}

/** Sessions of the coach between two India dates (generated + stored). */
function coachSessions(week, from, to, now) {
  const generated = regularSessions({ plans: week.plans, enrollments: week.enrollments, from, to });
  return mergeSessions(generated, week.sessions, { from, to, now });
}

/** One session by id: a stored make-up, or a generated regular session (overlaid). */
function findSession(week, sessionId, now) {
  const parsed = parseSessionId(sessionId);
  if (!parsed) throw new NotFoundError('Session not found');
  if (parsed.type === 'm') {
    const stored = week.sessions.find((s) => s.id === sessionId);
    if (!stored) throw new NotFoundError('Session not found');
    return mergeSessions([], [stored], { from: stored.date, to: stored.date, now })[0];
  }
  const found = coachSessions(week, parsed.date, parsed.date, now).find((s) => s.id === sessionId);
  if (!found) throw new NotFoundError('Session not found');
  return found;
}

function coachView(s, names) {
  return {
    id: s.id,
    kind: s.kind,
    status: s.status,
    plan: { id: s.planId, name: s.planName ?? names.plans.get(s.planId) ?? null },
    format: s.format,
    date: s.date,
    start: s.start,
    minutes: s.minutes,
    students: s.enrollmentIds.map((id) => ({
      enrollmentId: id,
      name: names.students.get(id) ?? null,
      attendance: s.attendance?.[id] ?? null,
    })),
    reason: s.reason ?? null,
    makeupFor: s.makeupFor ?? null,
  };
}

const namesOf = (week) => ({
  plans: new Map(week.plans.map((p) => [p.id, p.name])),
  students: new Map(week.enrollments.map((e) => [e.id, e.studentName])),
});

/** Writes a session the first time it is marked, or updates it. */
async function saveSession(session, existing, patch, tx) {
  if (existing) {
    await sessionsRepository.update(session.id, patch, { tx });
    return;
  }
  await sessionsRepository.create(
    session.id,
    {
      coachId: patch.coachId,
      planId: session.planId,
      format: session.format,
      enrollmentIds: session.enrollmentIds,
      kind: session.kind,
      status: patch.status,
      date: session.date,
      start: session.start,
      minutes: session.minutes,
      attendance: patch.attendance ?? {},
      reason: patch.reason ?? null,
      makeupFor: null,
      markedBy: patch.markedBy ?? null,
      markedAt: patch.markedAt ?? null,
    },
    { tx },
  );
}

/** Tells each student of a session about a change. Never throws. */
async function notifyStudents(week, enrollmentIds, send) {
  for (const id of enrollmentIds) {
    const e = week.enrollments.find((x) => x.id === id);
    if (e) await send(e);
  }
}

/** A student's sessions (generated from their own plan + stored), oldest first. */
async function enrollmentSessions(e, now, untilDays = 14) {
  if (!e.startDate) return [];
  const last = lastSessionDate(e);
  const to = [addDays(todayIst(now), untilDays), last].filter(Boolean).sort()[0];
  const plan = await plansRepository.findPlan(e.planId);
  const generated = regularSessions({
    plans: plan ? [plan] : [],
    enrollments: [e],
    from: e.startDate,
    to,
  })
    // A group session is listed for this student only.
    .map((s) => ({ ...s, enrollmentIds: [e.id] }));
  const stored = await sessionsRepository.listByEnrollment(e.id);
  return mergeSessions(generated, stored, { from: e.startDate, to: addDays(to, 365), now }).filter(
    (s) => s.enrollmentIds.includes(e.id),
  );
}

/** The current paid period (for attendance %), or the whole plan when unknown. */
async function currentPeriod(e, today) {
  const payments = await plansRepository.listPaymentsByEnrollment(e.id);
  const p = payments.find(
    (x) =>
      x.status === 'captured' && !x.refundStatus && x.periodStart <= today && today <= x.periodEnd,
  );
  return { payments, from: p?.periodStart ?? e.startDate, to: p?.periodEnd ?? e.endDate };
}

export const sessionsService = {
  // ---------------------------------------------------------------- coach

  /** The coach's sessions between two India dates (default: the next 7 days). */
  async listForCoach(uid, { from, to } = {}, now = new Date()) {
    const coach = await coachOf(uid);
    const start = from ?? todayIst(now);
    const end = to ?? addDays(start, 6);
    if (end < start) throw new BadRequestError('`to` must not be before `from`.');
    if (datesBetween(start, end).length > MAX_RANGE_DAYS) {
      throw new BadRequestError(`Ask for at most ${MAX_RANGE_DAYS} days at a time.`);
    }
    const week = await readCoachWeek(coach.id);
    const names = namesOf(week);
    return coachSessions(week, start, end, now).map((s) => coachView(s, names));
  },

  /** Marks students present or absent (the session becomes "held"). */
  async markAttendance(uid, sessionId, marks, now = new Date()) {
    const coach = await coachOf(uid);
    const settings = await plansRepository.getSettings();
    await runTransaction(async (tx) => {
      await trialsRepository.readCoachLock(coach.id, tx);
      const week = await readCoachWeek(coach.id, { tx });
      const session = findSession(week, sessionId, now);
      if (session.status === SESSION_STATUS.CANCELLED)
        throw new ConflictError('This make-up was cancelled.');
      const problem = markable(session, now, settings.attendanceEditDays);
      if (problem === 'not_started')
        throw new ConflictError('Attendance can be marked once the session has started.');
      if (problem === 'too_old') {
        throw new ConflictError(
          `Attendance can be changed up to ${settings.attendanceEditDays} days after a session.`,
        );
      }
      const unknown = marks.filter((m) => !session.enrollmentIds.includes(m.enrollmentId));
      if (unknown.length) {
        throw new BadRequestError(
          `Not a student of this session: ${unknown.map((m) => m.enrollmentId).join(', ')}.`,
        );
      }
      const attendance = { ...session.attendance };
      for (const m of marks) attendance[m.enrollmentId] = m.status;
      const existing = week.sessions.find((s) => s.id === sessionId);
      await saveSession(
        session,
        existing,
        {
          coachId: coach.id,
          status: SESSION_STATUS.HELD,
          attendance,
          reason: null,
          markedBy: uid,
          markedAt: now,
        },
        tx,
      );
      trialsRepository.touchCoachLock(coach.id, tx);
    });
    const week = await readCoachWeek(coach.id);
    return coachView(findSession(week, sessionId, now), namesOf(week));
  },

  /** The coach can't take a session: each student is owed a make-up and is told. */
  async markMissed(uid, sessionId, reason, log = logger, now = new Date()) {
    const coach = await coachOf(uid);
    const settings = await plansRepository.getSettings();
    const { session, week } = await runTransaction(async (tx) => {
      await trialsRepository.readCoachLock(coach.id, tx);
      const w = await readCoachWeek(coach.id, { tx });
      const s = findSession(w, sessionId, now);
      if (s.kind !== SESSION_KIND.REGULAR) {
        throw new BadRequestError(
          'For a make-up, cancel it instead (POST /coaches/me/makeups/:id/cancel).',
        );
      }
      if (s.status === SESSION_STATUS.HELD)
        throw new ConflictError('Attendance was already marked for this session.');
      if (s.status === SESSION_STATUS.COACH_MISSED) return { session: s, week: w, already: true };
      if (markable(s, now, settings.attendanceEditDays) === 'too_old') {
        throw new ConflictError(
          `Sessions can be changed up to ${settings.attendanceEditDays} days afterwards.`,
        );
      }
      const existing = w.sessions.find((x) => x.id === sessionId);
      await saveSession(
        s,
        existing,
        {
          coachId: coach.id,
          status: SESSION_STATUS.COACH_MISSED,
          attendance: {},
          reason: reason ?? null,
          markedBy: uid,
          markedAt: now,
        },
        tx,
      );
      trialsRepository.touchCoachLock(coach.id, tx);
      return {
        session: { ...s, status: SESSION_STATUS.COACH_MISSED, reason: reason ?? null },
        week: w,
      };
    });
    await notifyStudents(week, session.enrollmentIds, (e) =>
      planNotifications.sessionCancelled(e, { when: sessionWhen(session), reason }, log),
    );
    return coachView(session, namesOf(week));
  },

  /** Leave: every session from `from` to `to` is missed (make-ups owed); students are told once. */
  async leave(uid, { from, to, reason }, log = logger, now = new Date()) {
    const coach = await coachOf(uid);
    if (to < from) throw new BadRequestError('`to` must not be before `from`.');
    if (from < todayIst(now)) throw new BadRequestError('Leave can start today at the earliest.');
    if (datesBetween(from, to).length > MAX_LEAVE_DAYS) {
      throw new BadRequestError(`Leave can be at most ${MAX_LEAVE_DAYS} days at a time.`);
    }
    const { missed, week } = await runTransaction(async (tx) => {
      await trialsRepository.readCoachLock(coach.id, tx);
      const w = await readCoachWeek(coach.id, { tx });
      const sessions = coachSessions(w, from, to, now).filter(
        (s) => s.kind === SESSION_KIND.REGULAR && ['upcoming', 'unmarked'].includes(s.status),
      );
      for (const s of sessions) {
        const existing = w.sessions.find((x) => x.id === s.id);
        await saveSession(
          s,
          existing,
          {
            coachId: coach.id,
            status: SESSION_STATUS.COACH_MISSED,
            attendance: {},
            reason: reason ?? 'Coach on leave',
            markedBy: uid,
            markedAt: now,
          },
          tx,
        );
      }
      trialsRepository.touchCoachLock(coach.id, tx);
      return { missed: sessions, week: w };
    });
    const students = [...new Set(missed.flatMap((s) => s.enrollmentIds))];
    const range = from === to ? from : `${from} to ${to}`;
    await notifyStudents(week, students, (e) =>
      planNotifications.sessionCancelled(
        e,
        {
          when: `${range} (${missed.filter((s) => s.enrollmentIds.includes(e.id)).length} session(s), coach on leave)`,
          reason,
        },
        log,
      ),
    );
    return { sessionsMissed: missed.length, studentsTold: students.length };
  },

  /** Schedules the make-up for a missed session (one make-up per missed session). */
  async scheduleMakeup(uid, { makeupFor, date, start }, log = logger, now = new Date()) {
    const coach = await coachOf(uid);
    const settings = await plansRepository.getSettings();
    const id = sessionsRepository.newMakeupId();
    const { makeup, week } = await runTransaction(async (tx) => {
      await trialsRepository.readCoachLock(coach.id, tx);
      const w = await readCoachWeek(coach.id, { tx });
      const missed = findSession(w, makeupFor, now);
      if (missed.kind !== SESSION_KIND.REGULAR || missed.status !== SESSION_STATUS.COACH_MISSED) {
        throw new ConflictError('Make-ups are for sessions the coach missed.');
      }
      const taken = w.sessions.some(
        (s) =>
          s.kind === SESSION_KIND.MAKEUP &&
          s.makeupFor === makeupFor &&
          [SESSION_STATUS.SCHEDULED, SESSION_STATUS.HELD].includes(s.status),
      );
      if (taken) throw new ConflictError('A make-up is already scheduled for this session.');

      const at = fromIst(date, start);
      if (!at) throw new BadRequestError('Enter a valid date (YYYY-MM-DD) and time (HH:mm).');
      if (at <= now) throw new BadRequestError('Pick a time in the future.');
      const students = w.enrollments.filter((e) => missed.enrollmentIds.includes(e.id));
      const lastEnd =
        students
          .map((e) => e.endDate)
          .filter(Boolean)
          .sort()
          .at(-1) ?? todayIst(now);
      const latest = addDays(lastEnd, settings.makeupWindowDays);
      if (date > latest) {
        throw new BadRequestError(
          `Schedule the make-up by ${latest} (${settings.makeupWindowDays} days after the plan ends).`,
        );
      }
      const interval = sessionInterval({ date, start, minutes: missed.minutes });
      const busy = [
        ...commitmentIntervals(
          commitmentsOf(w.plans, w.enrollments, now),
          fromIst(date, '00:00'),
          0,
        ),
        ...[...upcomingTrials(w.trials, now), ...upcomingMakeups(w.sessions, now)].map((t) => ({
          start: t.start,
          end: addMinutes(t.start, t.durationMinutes),
        })),
      ];
      if (busy.some((b) => overlaps(interval.start, interval.end, b.start, b.end))) {
        throw new ConflictError(
          'The coach has another class or trial at this time. Pick another time.',
        );
      }
      const data = {
        coachId: coach.id,
        planId: missed.planId,
        format: missed.format,
        enrollmentIds: missed.enrollmentIds,
        kind: SESSION_KIND.MAKEUP,
        status: SESSION_STATUS.SCHEDULED,
        date,
        start,
        minutes: missed.minutes,
        attendance: {},
        reason: null,
        makeupFor,
        markedBy: uid,
        markedAt: now,
      };
      await sessionsRepository.create(id, data, { tx });
      trialsRepository.touchCoachLock(coach.id, tx);
      return { makeup: { id, ...data, planName: null }, week: w };
    });
    await notifyStudents(week, makeup.enrollmentIds, (e) =>
      planNotifications.makeupScheduled(e, { when: sessionWhen(makeup) }, log),
    );
    return coachView(makeup, namesOf(week));
  },

  /** Cancels a planned make-up (the students are owed one again). */
  async cancelMakeup(uid, sessionId, now = new Date()) {
    const coach = await coachOf(uid);
    const session = await sessionsRepository.findById(sessionId);
    if (!session || session.coachId !== coach.id || session.kind !== SESSION_KIND.MAKEUP) {
      throw new NotFoundError('Make-up not found');
    }
    if (session.status !== SESSION_STATUS.SCHEDULED)
      throw new ConflictError(`This make-up is ${session.status}.`);
    await sessionsRepository.update(sessionId, {
      status: SESSION_STATUS.CANCELLED,
      markedBy: uid,
      markedAt: now,
    });
    const week = await readCoachWeek(coach.id);
    return coachView(findSession(week, sessionId, now), namesOf(week));
  },

  // ---------------------------------------------------------------- student

  /** A student's numbers for the current period, plus make-ups owed (for views and cancelling). */
  async statsFor(e, now = new Date()) {
    const today = todayIst(now);
    const [sessions, period] = await Promise.all([
      enrollmentSessions(e, now),
      currentPeriod(e, today),
    ]);
    return {
      stats: studentStats(e.id, sessions, { from: period.from, to: period.to }),
      payments: period.payments,
      sessions,
      today,
    };
  },

  /** The customer's sessions for one plan: past sessions with attendance, upcoming, make-ups. */
  async listForEnrollment(e, now = new Date()) {
    if (
      ![ENROLLMENT_STATUS.ACTIVE, ENROLLMENT_STATUS.ENDED, ENROLLMENT_STATUS.CANCELLED].includes(
        e.status,
      )
    ) {
      return { stats: null, sessions: [] };
    }
    const { stats, sessions } = await this.statsFor(e, now);
    return {
      stats,
      sessions: sessions.map((s) => ({
        id: s.id,
        kind: s.kind,
        date: s.date,
        start: s.start,
        minutes: s.minutes,
        status:
          s.status === SESSION_STATUS.HELD ? (s.attendance?.[e.id] ?? 'not_marked') : s.status, // upcoming, unmarked, coach_missed, scheduled (make-up), cancelled
        reason: s.reason ?? null,
        makeupFor: s.makeupFor ?? null,
      })),
    };
  },
};
