import { describe, expect, it } from 'vitest';

import { PLAN_SETTINGS_DEFAULTS } from '#src/modules/coaching/plan.model.js';
import {
  cancellationQuote,
  groupSessionId,
  lastSessionDate,
  markable,
  mergeSessions,
  oneToOneSessionId,
  parseSessionId,
  regularSessions,
  studentStats,
} from '#src/modules/coaching/plan-sessions.js';
import { fromIst } from '#src/modules/coaching/trial-time.js';

// 7 Dec 2026 is a Monday.
const plan = {
  id: 'planAAAAAAAAAAAA',
  name: 'Morning batch',
  format: 'group',
  sessionMinutes: 60,
  schedule: [
    { day: 'mon', start: '06:00' },
    { day: 'wed', start: '06:00' },
  ],
};
const student = (overrides = {}) => ({
  id: 'enrlAAAAAAAAAAAA',
  planId: plan.id,
  planName: plan.name,
  format: 'group',
  status: 'active',
  startDate: '2026-12-07',
  endDate: '2027-01-06',
  schedule: plan.schedule,
  sessionMinutes: 60,
  ...overrides,
});

describe('session ids', () => {
  it('are deterministic and parse back', () => {
    expect(groupSessionId(plan.id, '2026-12-07', '06:00')).toBe(
      'g_planAAAAAAAAAAAA_2026-12-07_0600',
    );
    expect(parseSessionId('g_planAAAAAAAAAAAA_2026-12-07_0600')).toEqual({
      type: 'g',
      ref: plan.id,
      date: '2026-12-07',
      start: '06:00',
    });
    expect(parseSessionId(oneToOneSessionId('enrlAAAAAAAAAAAA', '2026-12-08', '17:30')).start).toBe(
      '17:30',
    );
    expect(parseSessionId('m_abcdefghij1234567890').type).toBe('m');
    expect(parseSessionId('x_nope')).toBeNull();
    expect(parseSessionId('g_planAAAAAAAAAAAA_2026-12-07_2460')).toBeNull();
  });
});

describe('generated sessions', () => {
  it("lists a batch's sessions for the students who attend that day", () => {
    const late = student({ id: 'enrlBBBBBBBBBBBB', startDate: '2026-12-09' });
    const sessions = regularSessions({
      plans: [plan],
      enrollments: [student(), late],
      from: '2026-12-07',
      to: '2026-12-13',
    });
    expect(sessions.map((s) => [s.date, s.enrollmentIds.length])).toEqual([
      ['2026-12-07', 1],
      ['2026-12-09', 2],
    ]);
  });

  it('stops the day before a plan was cancelled', () => {
    const cancelled = student({ status: 'cancelled', cancelledAt: fromIst('2026-12-09', '05:00') });
    expect(lastSessionDate(cancelled)).toBe('2026-12-08');
    const sessions = regularSessions({
      plans: [plan],
      enrollments: [cancelled],
      from: '2026-12-07',
      to: '2026-12-13',
    });
    expect(sessions.map((s) => s.date)).toEqual(['2026-12-07']);
    expect(lastSessionDate(student({ status: 'awaiting_payment', startDate: null }))).toBeNull();
  });

  it('overlays what the coach marked and adds make-ups', () => {
    const generated = regularSessions({
      plans: [plan],
      enrollments: [student()],
      from: '2026-12-07',
      to: '2026-12-09',
    });
    const stored = [
      { ...generated[0], status: 'held', attendance: { enrlAAAAAAAAAAAA: 'present' } },
      {
        id: 'm_abcdefghij1234567890',
        kind: 'makeup',
        planId: plan.id,
        format: 'group',
        date: '2026-12-08',
        start: '12:00',
        minutes: 60,
        enrollmentIds: ['enrlAAAAAAAAAAAA'],
        status: 'scheduled',
        makeupFor: generated[1].id,
      },
    ];
    const merged = mergeSessions(generated, stored, {
      from: '2026-12-07',
      to: '2026-12-09',
      now: fromIst('2026-12-08', '09:00'),
    });
    expect(merged.map((s) => [s.date, s.kind, s.status])).toEqual([
      ['2026-12-07', 'regular', 'held'],
      ['2026-12-08', 'makeup', 'scheduled'],
      ['2026-12-09', 'regular', 'upcoming'],
    ]);
  });
});

describe('attendance and the cancellation rule', () => {
  const id = 'enrlAAAAAAAAAAAA';
  const s = (status, mark, extra = {}) => ({
    kind: 'regular',
    status,
    date: '2026-12-07',
    enrollmentIds: [id],
    attendance: mark ? { [id]: mark } : {},
    ...extra,
  });

  it('counts attendance over held sessions, and make-ups owed', () => {
    const stats = studentStats(
      id,
      [
        s('held', 'present'),
        s('held', 'absent'),
        s('held', 'absent'),
        s('coach_missed'),
        s('coach_missed'),
        s('scheduled', null, { kind: 'makeup' }),
      ],
      {},
    );
    expect(stats).toEqual({
      sessionsHeld: 3,
      sessionsAttended: 1,
      attendancePercent: 33,
      missedByCoach: 2,
      makeupsScheduled: 1,
      makeupsOwed: 1,
    });
  });

  const payments = [
    {
      id: 'p1',
      status: 'captured',
      planPrice: 6999,
      months: 3,
      periodStart: '2026-12-01',
      periodEnd: '2027-02-28',
    },
    {
      id: 'p2',
      status: 'captured',
      planPrice: 2500,
      months: 1,
      periodStart: '2027-03-01',
      periodEnd: '2027-03-31',
    },
    { id: 'p3', status: 'pending', planPrice: 2500, months: 1, periodStart: null, periodEnd: null },
  ];
  const quote = (attendancePercent, overrideCurrent = null) =>
    cancellationQuote({
      payments,
      today: '2026-12-20',
      stats: {
        attendancePercent,
        sessionsHeld: 10,
        sessionsAttended: attendancePercent / 10,
        makeupsOwed: 0,
      },
      settings: PLAN_SETTINGS_DEFAULTS,
      overrideCurrent,
    });

  it('refunds 50% of one month when attendance is below 40%, and periods not started in full', () => {
    const low = quote(30);
    expect(low.rule).toEqual({ refundPercent: 50, attendanceBelowPercent: 40, eligible: true });
    expect(low.currentPeriod).toEqual({
      start: '2026-12-01',
      end: '2027-02-28',
      monthlyPrice: 2333,
    });
    expect(low.refunds).toEqual([
      { paymentId: 'p1', amount: 1167, part: 'current' },
      { paymentId: 'p2', amount: 2500, part: 'future' },
    ]);
    expect(low.refundTotal).toBe(3667);
  });

  it('refunds nothing for the current period at 40% attendance or more', () => {
    const ok = quote(40);
    expect(ok.rule.eligible).toBe(false);
    expect(ok.refunds).toEqual([{ paymentId: 'p2', amount: 2500, part: 'future' }]);
    // An admin can override the current period (never above its price).
    expect(quote(90, 99999).refunds[0]).toEqual({ paymentId: 'p1', amount: 6999, part: 'current' });
  });

  it('lets the coach mark sessions that started, until the edit window ends', () => {
    const session = { date: '2026-12-07', start: '06:00' };
    expect(markable(session, fromIst('2026-12-07', '05:59'), 3)).toBe('not_started');
    expect(markable(session, fromIst('2026-12-07', '06:00'), 3)).toBeNull();
    expect(markable(session, fromIst('2026-12-10', '20:00'), 3)).toBeNull();
    expect(markable(session, fromIst('2026-12-11', '06:00'), 3)).toBe('too_old');
  });
});
