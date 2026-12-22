import { describe, expect, it } from 'vitest';

import { TRIAL_SETTINGS_DEFAULTS } from '#src/modules/coaching/trial.model.js';
import { placeOf, trialMessages } from '#src/modules/coaching/trial-notifications.js';
import {
  ageGroupOf,
  holdsPlace,
  placesTaken,
  runsOn,
  slotProblem,
  studentProblem,
} from '#src/modules/coaching/trial-slots.js';
import {
  availabilityProblem,
  formatIst,
  fromIst,
  toIst,
} from '#src/modules/coaching/trial-time.js';
import {
  acceptProposalBody,
  requestTrialBody,
  trialSettingsBody,
  trialSlotBody,
  trialSlotPatchBody,
} from '#src/modules/coaching/trials.schema.js';
import { blockedInterval, busyOf, trialViews } from '#src/modules/coaching/trials.service.js';

const at = (date, time) => fromIst(date, time);
const SAT = '2026-12-05'; // a Saturday

describe('India time', () => {
  it('converts dates and times in India to instants and back', () => {
    expect(at(SAT, '07:00').toISOString()).toBe('2026-12-05T01:30:00.000Z');
    expect(toIst(at(SAT, '07:00'))).toEqual({ date: SAT, time: '07:00', day: 'sat', minutes: 420 });
    // 23:30 India time on Saturday is still Saturday, although it is Saturday 18:00 UTC.
    expect(toIst(at(SAT, '23:30')).day).toBe('sat');
    expect(at('2026-02-30', '07:00')).toBeNull();
    expect(at(SAT, '7:00')).toBeNull();
    expect(formatIst(at(SAT, '17:30'))).toMatch(/Sat.*5 Dec.*5:30 PM/);
  });

  it('refuses overlapping or inverted weekly windows', () => {
    expect(availabilityProblem([{ day: 'mon', start: '09:00', end: '08:00' }])).toMatch(
      /start must be before end/,
    );
    expect(
      availabilityProblem([
        { day: 'mon', start: '06:00', end: '09:00' },
        { day: 'mon', start: '08:00', end: '10:00' },
      ]),
    ).toMatch(/overlap/);
    expect(
      availabilityProblem([
        { day: 'mon', start: '06:00', end: '09:00' },
        { day: 'mon', start: '09:00', end: '10:00' },
        { day: 'tue', start: '06:00', end: '09:00' },
      ]),
    ).toBeNull();
  });
});

const trial = (overrides = {}) => ({
  id: 't1',
  coachId: 'c1',
  coachName: 'Rohan Kulkarni',
  userUid: 'u1',
  customerName: 'Priya',
  customerPhone: '+919876543210',
  forWhom: 'child',
  studentName: 'Aarav',
  studentAge: 9,
  skillLevel: 'beginner',
  mode: 'venue',
  venue: {
    key: 'turf:x',
    type: 'turf',
    turfId: 'x',
    name: 'Green Field',
    address: 'Ring Road',
    area: null,
  },
  homeAddress: null,
  homeArea: null,
  start: at(SAT, '07:00'),
  durationMinutes: 60,
  status: 'confirmed',
  proposedStart: null,
  price: 299,
  paymentId: 'pay_1',
  refundStatus: 'none',
  ...overrides,
});

describe('trial rules', () => {
  const now = at(SAT, '01:00');

  it('knows which trials block the coach', () => {
    expect(blockedInterval(trial(), now)).toEqual({
      start: at(SAT, '07:00'),
      end: at(SAT, '08:00'),
    });
    // A proposed trial blocks the proposed time, not the old one.
    expect(
      blockedInterval(trial({ status: 'proposed', proposedStart: at(SAT, '17:00') }), now),
    ).toEqual({ start: at(SAT, '17:00'), end: at(SAT, '18:00') });
    // Unpaid holds block until they expire.
    const hold = { status: 'awaiting_payment', holdExpiresAt: at(SAT, '01:30') };
    expect(blockedInterval(trial(hold), now)).not.toBeNull();
    expect(blockedInterval(trial(hold), at(SAT, '02:00'))).toBeNull();
    for (const status of ['cancelled', 'expired', 'completed', 'no_show']) {
      expect(blockedInterval(trial({ status }), now)).toBeNull();
    }
  });

  it('releases the old slot place of a proposed trial but keeps its new time busy', () => {
    const occurrence = { slotId: 'slot1', start: at(SAT, '07:00') };
    // A booked customer shares the occurrence (its capacity limits them): not "busy".
    expect(busyOf([trial({ id: 't1', slotId: 'slot1' })], now, undefined, occurrence)).toEqual([]);
    // Moved by the coach to 07:30: its place at 07:00 is free, but 07:30-08:30 is taken, so a
    // new booking on the 07:00 occurrence (overlapping it) sees the coach busy.
    const moved = trial({
      id: 't1',
      slotId: 'slot1',
      status: 'proposed',
      proposedStart: at(SAT, '07:30'),
    });
    expect(placesTaken([moved], 'slot1', at(SAT, '07:00'), now)).toBe(0);
    expect(busyOf([moved], now, undefined, occurrence)).toEqual([
      { start: at(SAT, '07:30'), end: at(SAT, '08:30') },
    ]);
  });

  it('reads the proposal the customer saw when accepting it (optional)', () => {
    expect(acceptProposalBody.parse(undefined)).toEqual({});
    expect(acceptProposalBody.parse({ proposedStart: '' })).toEqual({ proposedStart: undefined });
    expect(acceptProposalBody.parse({ proposedStart: '2026-12-05T12:00:00.000Z' })).toEqual({
      proposedStart: new Date('2026-12-05T12:00:00.000Z'),
    });
    expect(acceptProposalBody.safeParse({ proposedStart: 'tomorrow' }).success).toBe(false);
    expect(acceptProposalBody.safeParse({ other: 1 }).success).toBe(false);
  });

  it('tells the app whether the customer may still cancel or reschedule (4 h cut-off)', () => {
    const view = (status, nowAt) =>
      trialViews.customer(trial({ status }), TRIAL_SETTINGS_DEFAULTS, at(SAT, nowAt));
    expect(view('confirmed', '02:59')).toMatchObject({ canCancel: true, canReschedule: true });
    expect(view('confirmed', '03:01')).toMatchObject({ canCancel: false, canReschedule: false });
    // A proposed time can always be declined; nothing can be done with a finished trial.
    expect(view('proposed', '06:00')).toMatchObject({ canCancel: true, canReschedule: false });
    expect(view('completed', '01:00')).toMatchObject({ canCancel: false, canReschedule: false });
  });

  it('shows the coach the customer, not the payment', () => {
    const coachView = trialViews.coach(trial(), TRIAL_SETTINGS_DEFAULTS, now);
    expect(coachView.customer).toEqual({ name: 'Priya', phone: '+919876543210' });
    expect(coachView).not.toHaveProperty('payment');
    expect(coachView).not.toHaveProperty('refund');
    expect(coachView.start).toMatchObject({ date: SAT, time: '07:00' });
    // Before the start: move or cancel; after it: mark completed or no-show.
    expect(coachView).toMatchObject({ canPropose: true, canCancel: true, canMarkOutcome: false });
    expect(trialViews.coach(trial(), TRIAL_SETTINGS_DEFAULTS, at(SAT, '07:30'))).toMatchObject({
      canPropose: false,
      canCancel: false,
      canMarkOutcome: true,
    });
  });

  it("shows the customer the coach's plans once the trial is completed", () => {
    const view = (status) => trialViews.customer(trial({ status }), TRIAL_SETTINGS_DEFAULTS, now);
    expect(view('completed').showCoachPlans).toBe(true);
    for (const status of ['confirmed', 'no_show', 'cancelled']) {
      expect(view(status).showCoachPlans).toBe(false);
    }
  });
});

describe('trial request validation', () => {
  const body = (overrides = {}) => ({
    slotId: 'ts_abc',
    date: SAT,
    forWhom: 'child',
    studentName: 'aarav sharma',
    studentAge: '9',
    skillLevel: 'beginner',
    ...overrides,
  });
  const messages = (r) => r.error.issues.map((i) => i.message);

  it('books a slot on a date and cleans the name', () => {
    expect(requestTrialBody.parse(body())).toMatchObject({
      slotId: 'ts_abc',
      studentName: 'Aarav Sharma',
      studentAge: 9,
    });
    expect(
      requestTrialBody.safeParse(
        body({ homeArea: 'civil lines', homeAddress: '12 Palm Road, Civil Lines' }),
      ).success,
    ).toBe(true);
  });

  it('accepts the student nested, as the app sends it', () => {
    const nested = {
      slotId: 'ts_demo_home',
      date: SAT,
      student: { forWhom: 'child', name: 'aarav sharma', age: 13, skillLevel: 'advanced' },
      homeArea: 'Aundh',
      homeAddress: 'Home no 505, Aundh',
    };
    expect(requestTrialBody.parse(nested)).toEqual({
      slotId: 'ts_demo_home',
      date: SAT,
      forWhom: 'child',
      studentName: 'Aarav Sharma',
      studentAge: 13,
      skillLevel: 'advanced',
      homeArea: 'Aundh',
      homeAddress: 'Home no 505, Aundh',
    });
    expect(
      messages(requestTrialBody.safeParse({ ...nested, student: { ...nested.student, age: 2 } })),
    ).toContain('Age must be at least 3');
    // Unknown fields inside student are still rejected.
    expect(
      requestTrialBody.safeParse({ ...nested, student: { ...nested.student, extra: 1 } }).success,
    ).toBe(false);
  });

  it('checks the details', () => {
    expect(messages(requestTrialBody.safeParse(body({ slotId: undefined })))).toContain(
      'slotId is required',
    );
    expect(messages(requestTrialBody.safeParse(body({ date: '5 Dec' })))).toContain(
      'Date must be YYYY-MM-DD',
    );
    expect(messages(requestTrialBody.safeParse(body({ studentAge: 2 })))).toContain(
      'Age must be at least 3',
    );
    expect(messages(requestTrialBody.safeParse(body({ skillLevel: 'pro' })))).toContain(
      'Skill level must be beginner, intermediate or advanced',
    );
    // The time, mode and venue come from the slot.
    expect(requestTrialBody.safeParse(body({ time: '07:00' })).success).toBe(false);
  });

  it('trial settings: partial updates with bounds', () => {
    expect(trialSettingsBody.parse({ customerCancelRefundPercent: 50 })).toEqual({
      customerCancelRefundPercent: 50,
    });
    expect(trialSettingsBody.safeParse({ customerCancelRefundPercent: 150 }).success).toBe(false);
    expect(trialSettingsBody.safeParse({ slotStepMinutes: 20 }).success).toBe(false);
    expect(trialSettingsBody.safeParse({}).success).toBe(false);
    expect(trialSettingsBody.parse({ autoCompleteHours: 0 })).toEqual({ autoCompleteHours: 0 });
    expect(trialSettingsBody.safeParse({ autoCompleteHours: 200 }).success).toBe(false);
    expect(trialSettingsBody.safeParse({ outcomeReminderMinutesAfter: -1 }).success).toBe(false);
  });
});

describe('trial messages', () => {
  it('names the place and the student', () => {
    expect(placeOf(trial())).toBe('Green Field, Ring Road');
    expect(
      placeOf(
        trial({ mode: 'home', venue: null, homeArea: 'Civil Lines', homeAddress: '12 Palm Road' }),
      ),
    ).toBe('@Home, Civil Lines (12 Palm Road)');
    const coachText = trialMessages.trial_booked_coach(trial());
    expect(coachText).toContain('Aarav (9, beginner)');
    expect(coachText).toContain('+919876543210');
    expect(trialMessages.trial_booked_customer(trial())).toContain('₹299');
    expect(trialMessages.trial_booked_customer(trial({ price: 0 }))).not.toContain('₹');
    expect(trialMessages.trial_completed_customer(trial())).toMatch(
      /Coach \*Rohan Kulkarni\*.*plans/s,
    );
    expect(trialMessages.trial_outcome_reminder_coach(trial())).toMatch(
      /Aarav.*completed or no-show/,
    );
  });
});

describe('trial slots', () => {
  const slot = (overrides = {}) => ({
    id: 'ts_1',
    active: true,
    days: ['sat', 'sun'],
    start: '07:00',
    durationMinutes: 60,
    mode: 'venue',
    venueKey: 'turf:x',
    sportId: 'cricket',
    capacity: 3,
    price: 199,
    ageGroups: ['kids', 'teens'],
    skillLevels: [],
    validFrom: null,
    validUntil: null,
    note: null,
    cancelledDates: [],
    ...overrides,
  });
  const coach = {
    sportIds: ['cricket'],
    modes: ['venue', 'home'],
    ageGroups: ['kids', 'teens', 'adults'],
  };
  const keys = ['turf:x'];

  it('the coach creates a slot: defaults, "daily", clean lists', () => {
    expect(
      trialSlotBody.parse({ days: 'daily', start: '07:00', mode: 'venue', sportId: 'cricket' }),
    ).toEqual({
      days: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'],
      start: '07:00',
      durationMinutes: 60,
      mode: 'venue',
      sportId: 'cricket',
      capacity: 1,
      price: 0,
      skillLevels: [],
      validFrom: null,
      validUntil: null,
      note: null,
    });
    // Days and levels come back in week / level order, without repeats.
    expect(
      trialSlotBody.parse({
        days: ['sat', 'mon', 'sat'],
        start: '18:30',
        mode: 'venue',
        sportId: 'cricket',
        skillLevels: ['advanced', 'beginner'],
      }),
    ).toMatchObject({ days: ['mon', 'sat'], skillLevels: ['beginner', 'advanced'] });
    expect(
      trialSlotBody.safeParse({ days: [], start: '07:00', mode: 'venue', sportId: 'c' }).success,
    ).toBe(false);
    expect(
      trialSlotBody.safeParse({
        days: 'daily',
        start: '07:00',
        mode: 'venue',
        sportId: 'c',
        durationMinutes: 50,
      }).success,
    ).toBe(false);
    expect(trialSlotPatchBody.safeParse({}).success).toBe(false);
    expect(trialSlotPatchBody.parse({ capacity: '8', active: true })).toEqual({
      capacity: 8,
      active: true,
    });
  });

  it("checks a slot against the coach's profile and other slots", () => {
    expect(slotProblem(slot(), coach, [], keys)).toBeNull();
    expect(slotProblem(slot({ sportId: 'football' }), coach, [], keys)).toMatch(/sports/);
    expect(slotProblem(slot({ venueKey: 'turf:gone' }), coach, [], keys)).toMatch(/venues/);
    expect(slotProblem(slot({ mode: 'home', capacity: 2 }), coach, [], keys)).toMatch(/capacity 1/);
    expect(slotProblem(slot({ mode: 'home', capacity: 1 }), coach, [], keys)).toBeNull();
    expect(
      slotProblem(slot({ ageGroups: ['adults'] }), { ...coach, ageGroups: ['kids'] }, [], keys),
    ).toMatch(/does not include adults/);
    expect(slotProblem(slot({ start: '07:10' }), coach, [], keys)).toMatch(/quarter hour/);
    expect(slotProblem(slot({ start: '23:30' }), coach, [], keys)).toMatch(/midnight/);
    expect(
      slotProblem(slot({ validFrom: '2026-12-10', validUntil: '2026-12-01' }), coach, [], keys),
    ).toMatch(/validFrom/);
    // Overlapping another active slot on a shared day.
    const other = slot({ id: 'ts_2', days: ['sun', 'mon'], start: '07:30' });
    expect(slotProblem(slot(), coach, [other], keys)).toMatch(/overlaps your 07:30 .* sun/);
    expect(slotProblem(slot(), coach, [{ ...other, active: false }], keys)).toBeNull();
    expect(slotProblem(slot(), coach, [{ ...other, start: '08:00' }], keys)).toBeNull();
    // ... or only in date ranges that do not meet (a summer camp and a winter camp).
    expect(
      slotProblem(
        slot({ validUntil: '2026-06-30' }),
        coach,
        [{ ...other, validFrom: '2026-11-01' }],
        keys,
      ),
    ).toBeNull();
  });

  it('runs on its days, inside its dates, except cancelled ones', () => {
    expect(runsOn(slot(), SAT)).toBe(true);
    expect(runsOn(slot(), '2026-12-07')).toBe(false); // Monday
    expect(runsOn(slot({ active: false }), SAT)).toBe(false);
    expect(runsOn(slot({ validFrom: '2026-12-06' }), SAT)).toBe(false);
    expect(runsOn(slot({ validUntil: '2026-12-04' }), SAT)).toBe(false);
    expect(runsOn(slot({ cancelledDates: [SAT] }), SAT)).toBe(false);
  });

  it('counts confirmed bookings and running holds as taken places', () => {
    const start = at(SAT, '07:00');
    const now = at(SAT, '01:00');
    const booking = (status, extra = {}) => ({ slotId: 'ts_1', start, status, ...extra });
    const trials = [
      { id: 'a', ...booking('confirmed') },
      { id: 'b', ...booking('awaiting_payment', { holdExpiresAt: at(SAT, '01:20') }) },
      { id: 'c', ...booking('awaiting_payment', { holdExpiresAt: at(SAT, '00:50') }) }, // ran out
      { id: 'd', ...booking('cancelled') },
      { id: 'e', ...booking('confirmed', { start: at('2026-12-06', '07:00') }) }, // other date
      { id: 'f', ...booking('confirmed', { slotId: 'ts_2' }) }, // other slot
    ];
    expect(placesTaken(trials, 'ts_1', start, now)).toBe(2);
    expect(placesTaken(trials, 'ts_1', start, now, 'a')).toBe(1);
    expect(holdsPlace(trials[2], 'ts_1', start, now)).toBe(false);
  });

  it('checks the student fits the slot', () => {
    expect(ageGroupOf(12)).toBe('kids');
    expect(ageGroupOf(13)).toBe('teens');
    expect(ageGroupOf(18)).toBe('adults');
    expect(studentProblem(slot(), { studentAge: 9, skillLevel: 'beginner' })).toBeNull();
    expect(studentProblem(slot(), { studentAge: 30, skillLevel: 'beginner' })).toBe(
      'This trial is for kids, teens (the student is in adults).',
    );
    expect(
      studentProblem(slot({ skillLevels: ['beginner'] }), {
        studentAge: 9,
        skillLevel: 'advanced',
      }),
    ).toBe('This trial is for beginner players.');
  });
});
