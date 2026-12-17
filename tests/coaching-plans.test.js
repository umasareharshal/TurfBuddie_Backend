import { describe, expect, it } from 'vitest';

import { ENROLLMENT_STATUS } from '#src/modules/coaching/plan.model.js';
import { scheduleText } from '#src/modules/coaching/plan-notifications.js';
import {
  addDays,
  daysBetween,
  endDateFor,
  priceBreakdown,
  todayIst,
} from '#src/modules/coaching/plan-pricing.js';
import {
  commitmentIntervals,
  freeWeeklySlots,
  slotsProblem,
  trialOnSlot,
  weeklyOverlap,
} from '#src/modules/coaching/plan-schedule.js';
import { createPlanBody, enrollBody, updatePlanBody } from '#src/modules/coaching/plans.schema.js';
import {
  commitmentsOf,
  holdsPlace,
  planViews,
  seatsTaken,
} from '#src/modules/coaching/plans.service.js';
import { fromIst } from '#src/modules/coaching/trial-time.js';

describe('plan prices', () => {
  it('adds the platform fee for the customer and takes the commission from the coach', () => {
    expect(
      priceBreakdown({ price: 2500, months: 1, commissionPerMonth: 300, feeRate: 0.02 }),
    ).toEqual({
      months: 1,
      planPrice: 2500,
      platformFee: 50,
      total: 2550,
      amountPaise: 255000,
      commissionPerMonth: 300,
      commission: 300,
      coachShare: 2200,
      coachSharePaise: 220000,
    });
    // Longer plans: commission per month x months; the fee is on the price only.
    expect(
      priceBreakdown({ price: 6999, months: 3, commissionPerMonth: 300, feeRate: 0.02 }),
    ).toMatchObject({
      platformFee: 139.98,
      total: 7138.98,
      amountPaise: 713898,
      commission: 900,
      coachShare: 6099,
    });
  });
});

describe('plan dates (India)', () => {
  it('runs calendar months from the start day', () => {
    expect(endDateFor('2026-01-05', 1)).toBe('2026-02-04');
    expect(endDateFor('2026-12-01', 1)).toBe('2026-12-31');
    expect(endDateFor('2026-03-15', 12)).toBe('2027-03-14');
    // The target month has no such day: the period runs to that month's last day.
    expect(endDateFor('2026-01-31', 1)).toBe('2026-02-28');
    expect(endDateFor('2026-11-30', 3)).toBe('2027-02-28');
  });

  it('counts days and knows today in India', () => {
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(daysBetween('2026-12-01', '2026-12-04')).toBe(3);
    // 20:00 UTC on 30 Nov is already 1 Dec in India.
    expect(todayIst(new Date('2026-11-30T20:00:00Z'))).toBe('2026-12-01');
  });
});

describe('weekly schedules', () => {
  it('detects overlapping weekly slots', () => {
    const a = { day: 'mon', start: '06:00', minutes: 60 };
    expect(weeklyOverlap(a, { day: 'mon', start: '06:30', minutes: 60 })).toBe(true);
    expect(weeklyOverlap(a, { day: 'mon', start: '07:00', minutes: 60 })).toBe(false);
    expect(weeklyOverlap(a, { day: 'tue', start: '06:00', minutes: 60 })).toBe(false);
  });

  it('checks the slots a customer or coach picked', () => {
    expect(
      slotsProblem(
        [
          { day: 'mon', start: '06:00' },
          { day: 'mon', start: '18:00' },
        ],
        60,
      ),
    ).toMatch(/different days/);
    expect(slotsProblem([{ day: 'mon', start: '06:10' }], 60)).toMatch(/quarter hour/);
    expect(slotsProblem([{ day: 'mon', start: '23:30' }], 60)).toMatch(/midnight/);
    expect(
      slotsProblem(
        [
          { day: 'mon', start: '06:00' },
          { day: 'thu', start: '06:00' },
        ],
        60,
      ),
    ).toBeNull();
  });

  it('lists free weekly slots inside the hours, minus commitments', () => {
    const days = freeWeeklySlots({
      availability: [
        { day: 'mon', start: '06:00', end: '09:00' },
        { day: 'wed', start: '17:00', end: '18:00' },
      ],
      minutes: 60,
      commitments: [{ day: 'mon', start: '07:00', minutes: 60, label: 'batch' }],
      stepMinutes: 30,
    });
    expect(days).toEqual([
      { day: 'mon', times: ['06:00', '08:00'] }, // 06:30 and 07:30 overlap the 07:00 batch
      { day: 'wed', times: ['17:00'] },
    ]);
  });

  it('turns commitments into dated intervals for the trial calendar', () => {
    const now = fromIst('2026-12-05', '05:00'); // a Saturday
    const intervals = commitmentIntervals(
      [
        { day: 'sat', start: '06:00', minutes: 60, until: null, label: 'batch' },
        { day: 'mon', start: '17:00', minutes: 45, until: '2026-12-06', label: 'ended soon' },
      ],
      now,
      7,
    );
    // Saturday 5 and 12 Dec; the Monday slot ends before Monday 7 Dec.
    expect(intervals.map((i) => i.start.toISOString())).toEqual([
      '2026-12-05T00:30:00.000Z',
      '2026-12-12T00:30:00.000Z',
    ]);
  });

  it('keeps weekly slots off booked trials', () => {
    const trials = [{ start: fromIst('2026-12-07', '17:00'), durationMinutes: 60 }]; // Monday
    expect(trialOnSlot({ day: 'mon', start: '17:30' }, 60, trials)).not.toBeNull();
    expect(trialOnSlot({ day: 'mon', start: '18:00' }, 60, trials)).toBeNull();
  });

  it('formats a schedule for messages', () => {
    expect(
      scheduleText([
        { day: 'mon', start: '06:00' },
        { day: 'wed', start: '06:00' },
      ]),
    ).toBe('Mon, Wed 6:00 AM');
    expect(
      scheduleText([
        { day: 'tue', start: '06:30' },
        { day: 'sat', start: '17:00' },
      ]),
    ).toBe('Tue 6:30 AM, Sat 5:00 PM');
  });
});

describe("the coach's week", () => {
  const now = new Date('2026-12-05T00:00:00Z');
  const later = new Date('2026-12-05T01:00:00Z');
  const groupPlan = (overrides = {}) => ({
    id: 'p1',
    name: 'Morning batch',
    format: 'group',
    active: true,
    sessionMinutes: 60,
    capacity: 2,
    schedule: [{ day: 'mon', start: '06:00' }],
    ...overrides,
  });
  const enrollment = (overrides = {}) => ({
    id: 'e1',
    planId: 'p1',
    format: 'group',
    status: ENROLLMENT_STATUS.ACTIVE,
    holdExpiresAt: null,
    schedule: [],
    sessionMinutes: 60,
    studentName: 'Aarav',
    endDate: '2027-01-04',
    ...overrides,
  });

  it('counts seats: active plans and unpaid holds until they expire', () => {
    const list = [
      enrollment(),
      enrollment({ id: 'e2', status: ENROLLMENT_STATUS.AWAITING_PAYMENT, holdExpiresAt: later }),
      enrollment({ id: 'e3', status: ENROLLMENT_STATUS.CANCELLED }),
    ];
    expect(seatsTaken(groupPlan(), list, now)).toBe(2);
    expect(seatsTaken(groupPlan(), list, new Date('2026-12-05T02:00:00Z'))).toBe(1);
    expect(holdsPlace(enrollment({ status: ENROLLMENT_STATUS.ENDED }), now)).toBe(false);
  });

  it('takes group batch times and one-to-one slots', () => {
    const oneToOne = enrollment({
      id: 'e9',
      planId: 'p2',
      format: 'one_to_one',
      schedule: [{ day: 'tue', start: '18:00' }],
    });
    const commitments = commitmentsOf(
      [groupPlan(), groupPlan({ id: 'p3', active: false })],
      [oneToOne],
      now,
    );
    expect(commitments).toEqual([
      expect.objectContaining({ day: 'mon', start: '06:00', minutes: 60, until: null }),
      expect.objectContaining({ day: 'tue', start: '18:00', until: '2027-01-04' }),
    ]);
    // An inactive batch still takes its time while it has students.
    const withStudent = commitmentsOf([groupPlan({ active: false })], [enrollment()], now);
    expect(withStudent).toHaveLength(1);
  });

  it('shows customers prices with the fee, never the commission', () => {
    const plan = groupPlan({
      coachId: 'c1',
      sportId: 'cricket',
      mode: 'venue',
      venue: null,
      sessionsPerWeek: 1,
      prices: [{ months: 1, price: 2000 }],
    });
    const view = planViews.public(plan, { taken: 2, sellable: true });
    expect(view).toMatchObject({ seatsLeft: 0, available: false });
    expect(view.prices).toEqual([{ months: 1, price: 2000, platformFee: 40, total: 2040 }]);
    expect(JSON.stringify(view)).not.toMatch(/commission|coachReceives/);
    expect(planViews.manage(plan, { taken: 1, commission: 300 }).prices[0]).toMatchObject({
      commission: 300,
      coachReceives: 1700,
    });
  });
});

describe('plan request validation', () => {
  const messages = (r) => r.error.issues.map((i) => i.message);

  it('checks a new plan', () => {
    const plan = {
      name: 'Morning batch',
      sportId: 'cricket',
      format: 'group',
      mode: 'venue',
      venueKey: 'other:ground',
      sessionsPerWeek: 3,
      sessionMinutes: 60,
      schedule: [{ day: 'mon', start: '06:00' }],
      capacity: 15,
      prices: [{ months: 1, price: 2500 }],
    };
    expect(createPlanBody.safeParse(plan).success).toBe(true);
    expect(messages(createPlanBody.safeParse({ ...plan, sessionMinutes: 50 }))).toContain(
      'Session length must be in steps of 15 minutes',
    );
    expect(
      messages(createPlanBody.safeParse({ ...plan, prices: [{ months: 2, price: 100 }] })),
    ).toContain('months must be one of 1, 3, 6, 12');
    expect(updatePlanBody.safeParse({}).success).toBe(false);
  });

  it('checks a purchase', () => {
    const body = {
      months: '3',
      forWhom: 'child',
      studentName: 'aarav  sharma',
      studentAge: '9',
      skillLevel: 'beginner',
    };
    expect(enrollBody.parse(body)).toMatchObject({
      months: 3,
      studentName: 'Aarav Sharma',
      studentAge: 9,
    });
    expect(enrollBody.safeParse({ ...body, months: 2 }).success).toBe(false);
  });
});
