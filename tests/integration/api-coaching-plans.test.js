/**
 * Coaching chunk 3a: plans, buying and renewing, commission and coach payouts (by hand) against
 * the DEV project. Firebase Auth and WhatsApp are faked; plan payments go
 * through the payments platform with the real RazorpayGateway on an in-memory Razorpay SDK. Everything created here is deleted before and after (emails "@plans.example.test",
 * sport "test-coaching-plans").
 */
import { createHmac } from 'node:crypto';

import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createFakeRazorpayClient } from '../fixtures/fake-razorpay-client.js';

const state = vi.hoisted(() => {
  process.env.RAZORPAY_KEY_ID = 'rzp_test_plans';
  process.env.RAZORPAY_KEY_SECRET = 'test-razorpay-key-secret';
  process.env.RAZORPAY_WEBHOOK_SECRET = 'test-razorpay-webhook-secret';
  process.env.COACHING_ALERT_WHATSAPP_NUMBERS = '+919000000111';

  const accounts = new Map();
  let counter = 0;
  const authError = (code) => Object.assign(new Error(code), { code });
  const fakeAuth = {
    async verifyIdToken(token) {
      const match = /^test:(admin|coach|user):(.+)$/.exec(token);
      if (!match) throw authError('auth/argument-error');
      const [, role, uid] = match;
      return { uid, ...(role === 'admin' && { admin: true }), ...(role === 'coach' && { role }) };
    },
    async getUser(uid) {
      if (!accounts.has(uid)) throw authError('auth/user-not-found');
      return { ...accounts.get(uid) };
    },
    async getUserByEmail(email) {
      const found = [...accounts.values()].find((a) => a.email === email);
      if (!found) throw authError('auth/user-not-found');
      return found;
    },
    async createUser({ email, displayName }) {
      counter += 1;
      const uid = `testAuthPlanCoach${String(counter).padStart(6, '0')}`;
      accounts.set(uid, { uid, email, displayName });
      return { ...accounts.get(uid) };
    },
    async setCustomUserClaims(uid, claims) {
      accounts.get(uid).customClaims = claims;
    },
    async generatePasswordResetLink(email) {
      return `https://example.test/set-password?email=${encodeURIComponent(email)}`;
    },
    async deleteUser(uid) {
      accounts.delete(uid);
    },
    async revokeRefreshTokens() {},
  };

  const whatsapp = [];
  return { accounts, fakeAuth, whatsapp };
});

vi.mock('#src/infrastructure/firebase.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getAdminAuth: () => state.fakeAuth,
}));
vi.mock('#src/modules/whatsapp/whatsapp-sender.js', async (importOriginal) => ({
  ...(await importOriginal()),
  sendWhatsAppText: async (phone, message, { event } = {}) => {
    state.whatsapp.push({ phone, message, event });
    return { ok: true };
  },
}));

const { createApp } = await import('#src/app.js');
const { logger } = await import('#src/core/logger.js');
const { COLLECTIONS, collection } = await import('#src/infrastructure/collections.js');
const { enrollmentsService } = await import('#src/modules/coaching/enrollments.service.js');
const { sessionsService } = await import('#src/modules/coaching/sessions.service.js');
const { fromIst } = await import('#src/modules/coaching/trial-time.js');
const { addDays, endDateFor, todayIst } = await import('#src/modules/coaching/plan-pricing.js');
const { toIst } = await import('#src/modules/coaching/trial-time.js');
const { RazorpayGateway } = await import('#src/modules/payments/gateways/razorpay.gateway.js');
const { registerGateway, resetGateways } = await import('#src/modules/payments/gateways/index.js');
const { FAKE, seedDataset } = await import('../fixtures/firestore-fixtures.js');

const app = createApp();
const bearer = (role, uid) => ({ Authorization: `Bearer test:${role}:${uid}` });
const ADMIN = bearer('admin', FAKE.ADMIN_UID);
const PRIYA = bearer('user', FAKE.USER_UID);
const RAHUL = bearer('user', FAKE.LEGACY_USER_UID);
const MEERA = bearer('user', FAKE.OWNER_UID);
const DOMAIN = '@plans.example.test';
const SPORT = 'test-coaching-plans';
const ALL_DAY = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((day) => ({
  day,
  start: '00:00',
  end: '23:45',
}));

/** India date and weekday `days` from now. */
const dayPlus = (days) => toIst(new Date(Date.now() + days * 86_400_000));
const D2 = dayPlus(2);
const D3 = dayPlus(3);

const rzp = createFakeRazorpayClient();
const eventIds = new Set();
const newRefunds = (since) => [...rzp.refunds_.values()].slice(since);

/**
 * The customer (Priya) pays a plan's order (fake Razorpay), Razorpay sends payment.captured,
 * then the app reads GET /api/payments/:id.
 */
async function payPlan(payment, auth = PRIYA) {
  const paid = rzp.pay(payment.orderId);
  const hook = await webhook({ event: 'payment.captured', payload: { payment: { entity: paid } } });
  expect(hook.status).toBe(200);
  const res = await request(app).get(`/api/payments/${payment.paymentId}`).set(auth);
  return { res, paid };
}

/** A signed Razorpay webhook to the payments platform. */
function webhook(event) {
  const body = JSON.stringify(event);
  const eventId = `evt_TESTPLAN${Date.now()}_${eventIds.size}`;
  eventIds.add(eventId);
  return request(app)
    .post('/api/payments/webhooks/razorpay')
    .set('content-type', 'application/json')
    .set(
      'x-razorpay-signature',
      createHmac('sha256', process.env.RAZORPAY_WEBHOOK_SECRET).update(body).digest('hex'),
    )
    .set('x-razorpay-event-id', eventId)
    .send(body);
}

const enrollmentOf = async (headers, id) =>
  (await request(app).get(`/api/coaching/enrollments/${id}`).set(headers)).body.data.enrollment;
const messagesFor = (event) => state.whatsapp.filter((m) => m.event === event);

async function deleteWhere(name, field, value) {
  const snap = await collection(name).where(field, '==', value).get();
  for (const doc of snap.docs) await doc.ref.delete();
}

async function cleanUp() {
  const coaches = await collection(COLLECTIONS.COACHES).get();
  for (const doc of coaches.docs) {
    if (!String(doc.data().email ?? '').endsWith(DOMAIN)) continue;
    // Plan payments share their id with payments/{id}; remove those and their ledger entries.
    const planPayments = await collection(COLLECTIONS.COACH_PLAN_PAYMENTS)
      .where('coachId', '==', doc.id)
      .get();
    for (const pp of planPayments.docs) {
      const ledger = await collection(COLLECTIONS.LEDGER_ENTRIES)
        .where('paymentId', '==', pp.id)
        .get();
      for (const e of ledger.docs) await e.ref.delete();
      await collection(COLLECTIONS.PAYMENTS).doc(pp.id).delete();
    }
    for (const name of [
      COLLECTIONS.COACH_PLANS,
      COLLECTIONS.COACH_ENROLLMENTS,
      COLLECTIONS.COACH_PLAN_PAYMENTS,
      COLLECTIONS.COACH_TRIALS,
      COLLECTIONS.COACH_SESSIONS,
    ]) {
      await deleteWhere(name, 'coachId', doc.id);
    }
    await collection(COLLECTIONS.COACH_FINANCES).doc(doc.id).delete();
    await collection(COLLECTIONS.COACH_TRIAL_LOCKS).doc(doc.id).delete();
    await doc.ref.delete();
  }
  for (const id of eventIds) {
    await collection(COLLECTIONS.PAYMENT_EVENTS).doc(`razorpay_${id}`).delete();
  }
  await collection(COLLECTIONS.COACHING_SETTINGS).doc('plans').delete();
  await collection(COLLECTIONS.COACHING_SPORTS).doc(SPORT).delete();
  await collection(COLLECTIONS.COACHING_CITIES).doc('testplan-city').delete();
}

const ctx = {};

beforeAll(async () => {
  registerGateway(
    'razorpay',
    new RazorpayGateway({
      keyId: 'rzp_test_plans',
      keySecret: process.env.RAZORPAY_KEY_SECRET,
      webhookSecret: process.env.RAZORPAY_WEBHOOK_SECRET,
      client: rzp,
    }),
  );
  rzp.refundStatus = 'pending'; // refunds finish through the refund.processed webhook
  await seedDataset();
  await cleanUp();
  const sport = await request(app)
    .post('/api/admin/coaching/sports')
    .set(ADMIN)
    .send({ name: 'Test Coaching Plans' });
  expect(sport.status).toBe(201);
  const res = await request(app)
    .post('/api/admin/coaches')
    .set(ADMIN)
    .field(
      'data',
      JSON.stringify({
        name: 'Test Plan Coach',
        gender: 'male',
        sportIds: [SPORT],
        experienceYears: 7,
        languages: ['Hindi'],
        ageGroups: ['kids', 'adults'],
        modes: ['venue', 'home'],
        city: 'Testplan City',
        area: 'Dharampeth',
        venues: [{ type: 'other', name: 'Test Plan Ground', area: 'Dharampeth' }],
        homeAreas: ['Civil Lines'],
        prices: [
          { mode: 'venue', format: 'group', pricePerMonth: 2500 },
          { mode: 'home', format: 'one_to_one', pricePerMonth: 6000 },
        ],
        email: `test.plan.coach.${Date.now()}${DOMAIN}`,
        phone: '9000000301',
        idType: 'pan',
        idLast4: '1234',
      }),
    );
  expect(res.status).toBe(201);
  ctx.coach = res.body.data.coach;
  ctx.COACH = bearer('coach', ctx.coach.uid);
  const hours = await request(app)
    .put(`/api/admin/coaches/${ctx.coach.id}/availability`)
    .set(ADMIN)
    .send({ availability: ALL_DAY });
  expect(hours.status).toBe(200);
  // Free daily trials, to check trials stay off classes and make-up sessions.
  for (const start of ['05:30', '07:00', '12:00', '14:00']) {
    const slot = await request(app).post('/api/coaches/me/trial-slots').set(ctx.COACH).send({
      days: 'daily',
      start,
      mode: 'venue',
      venueKey: 'other:test-plan-ground',
      sportId: SPORT,
    });
    expect(slot.status).toBe(201);
  }
}, 180_000);

afterAll(async () => {
  resetGateways();
  await cleanUp();
  await seedDataset();
}, 180_000);

const groupPlan = {
  name: 'Morning batch',
  description: 'Basics for beginners',
  sportId: SPORT,
  format: 'group',
  mode: 'venue',
  venueKey: 'other:test-plan-ground',
  sessionsPerWeek: 1,
  sessionMinutes: 60,
  schedule: [{ day: D2.day, start: '06:00' }],
  capacity: 1,
  prices: [
    { months: 3, price: 6999 },
    { months: 1, price: 2500 },
  ],
};

const enroll = (headers, planId, body = {}) =>
  request(app)
    .post(`/api/coaches/${ctx.coach.id}/plans/${planId}/enroll`)
    .set(headers)
    .send({
      months: 1,
      forWhom: 'child',
      studentName: 'aarav',
      studentAge: 9,
      skillLevel: 'beginner',
      ...body,
    });

describe('plans and commission', () => {
  it('the coach creates a group batch; it is not for sale until the commission is set', async () => {
    const bad = await request(app)
      .post('/api/coaches/me/plans')
      .set(ctx.COACH)
      .send({ ...groupPlan, schedule: [] });
    expect(bad.status).toBe(400);
    expect(bad.body.error.message).toMatch(/needs 1 days in schedule/);

    const res = await request(app).post('/api/coaches/me/plans').set(ctx.COACH).send(groupPlan);
    expect(res.status).toBe(201);
    ctx.group = res.body.data.plan;
    expect(ctx.group).toMatchObject({
      format: 'group',
      capacity: 1,
      students: 0,
      venue: expect.objectContaining({ key: 'other:test-plan-ground', name: 'Test Plan Ground' }),
    });
    expect(ctx.group.prices.map((p) => p.months)).toEqual([1, 3]);
    expect(ctx.group.prices[0]).toMatchObject({ commission: null, coachReceives: null });

    const listing = await request(app).get(`/api/coaches/${ctx.coach.id}/plans`);
    expect(listing.body.data.plans[0]).toMatchObject({ available: false, seatsLeft: 1 });
    const early = await enroll(PRIYA, ctx.group.id);
    expect(early.status).toBe(409);
    expect(early.body.error.message).toBe('This coach is not taking plan bookings yet.');
  });

  it('admins set the commission per student per month (never more than a price)', async () => {
    const tooHigh = await request(app)
      .put(`/api/admin/coaches/${ctx.coach.id}/commission`)
      .set(ADMIN)
      .send({ commissionPerStudentMonth: 2600 });
    expect(tooHigh.status).toBe(400);
    expect(tooHigh.body.error.message).toMatch(/Morning batch \(1 month: ₹2500\)/);

    const res = await request(app)
      .put(`/api/admin/coaches/${ctx.coach.id}/commission`)
      .set(ADMIN)
      .send({ commissionPerStudentMonth: 300 });
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({
      commissionPerStudentMonth: 300,
      trialCommissionPercent: 0,
      trialCommissionSource: 'default',
    });

    const own = await request(app).get('/api/coaches/me/plans').set(ctx.COACH);
    expect(own.body.data.commissionPerStudentMonth).toBe(300);
    expect(own.body.data.plans[0].prices[1]).toMatchObject({
      months: 3,
      price: 6999,
      commission: 900,
      coachReceives: 6099,
    });

    const listing = await request(app).get(`/api/coaches/${ctx.coach.id}/plans`);
    expect(listing.body.data.platformFeeRate).toBe(0.02);
    expect(listing.body.data.plans[0].prices[0]).toEqual({
      months: 1,
      price: 2500,
      platformFee: 50,
      total: 2550,
    });
    expect(JSON.stringify(listing.body.data)).not.toMatch(/commission/);
  });
});

describe('buying a group plan', () => {
  it('holds the seat and returns the Razorpay order (price + platform fee)', async () => {
    const res = await enroll(PRIYA, ctx.group.id);
    expect(res.status).toBe(201);
    ctx.priyaEnrollment = res.body.data.enrollment;
    ctx.priyaPay = res.body.data.payment;
    expect(ctx.priyaEnrollment).toMatchObject({
      status: 'awaiting_payment',
      student: { name: 'Aarav', age: 9, forWhom: 'child', skillLevel: 'beginner' },
      schedule: [{ day: D2.day, start: '06:00' }],
      canCancel: true,
    });
    expect(ctx.priyaPay).toMatchObject({
      amount: 255000,
      breakdown: { price: 2500, platformFee: 50, total: 2550, months: 1 },
    });
    expect(ctx.priyaPay.paymentId).toBe(ctx.priyaPay.planPaymentId);
    expect(rzp.orders_.get(ctx.priyaPay.orderId)).toMatchObject({ amount: 255000 });

    // Capacity 1: the seat is held while Priya pays.
    const full = await enroll(RAHUL, ctx.group.id);
    expect(full.status).toBe(409);
    expect(full.body.error.message).toBe('This batch is full.');
  });

  it('payment starts the plan today; the coach share is owed until an admin pays it', async () => {
    state.whatsapp.splice(0);
    const { res, paid } = await payPlan(ctx.priyaPay);
    ctx.priyaPaid = paid.id;
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      payment: { status: 'fulfilled' },
      result: { enrollmentId: ctx.priyaEnrollment.id, planPaymentId: ctx.priyaPay.paymentId },
    });
    const today = todayIst();
    expect(await enrollmentOf(PRIYA, ctx.priyaEnrollment.id)).toMatchObject({
      status: 'active',
      startDate: today,
      endDate: endDateFor(today, 1),
    });
    const again = await webhook({
      event: 'payment.captured',
      payload: { payment: { entity: paid } },
    });
    expect(again.body.data.status).toBe('fulfilled');

    expect(messagesFor('plan_purchased_customer')).toHaveLength(1);
    expect(messagesFor('plan_purchased_customer')[0].message).toMatch(/Total paid: ₹2,550/);
    expect(messagesFor('plan_new_student_coach')).toHaveLength(1);
    expect(messagesFor('plan_purchased_team')[0]).toMatchObject({ phone: '+919000000111' });
    expect(messagesFor('plan_purchased_team')[0].message).toMatch(
      /coach ₹2,200, commission ₹300, fee ₹50/,
    );

    const payments = await request(app)
      .get(`/api/admin/coaching/plan-payments?coachId=${ctx.coach.id}`)
      .set(ADMIN);
    expect(payments.body.data.payments[0]).toMatchObject({
      status: 'captured',
      total: 2550,
      commission: 300,
      coachShare: 2200,
      transfer: { status: 'none', at: null, note: null },
    });
  });

  it('the customer sees the plan with its receipt; the coach sees the student', async () => {
    const mine = await request(app).get('/api/coaching/enrollments').set(PRIYA);
    const plan = mine.body.data.enrollments.find((e) => e.id === ctx.priyaEnrollment.id);
    expect(plan).toMatchObject({ status: 'active', canRenew: true, canCancel: true });
    expect(plan.payments[0]).toMatchObject({
      kind: 'new',
      price: 2500,
      platformFee: 50,
      total: 2550,
    });
    expect(JSON.stringify(plan)).not.toMatch(/commission|coachShare/);

    const students = await request(app).get('/api/coaches/me/students').set(ctx.COACH);
    expect(students.body.data.students).toHaveLength(1);
    expect(students.body.data.students[0]).toMatchObject({
      student: { name: 'Aarav' },
      customer: { name: expect.any(String) },
    });
    expect(JSON.stringify(students.body.data)).not.toMatch(/total|platformFee/);
  });

  it('days, times and format are locked while the plan has students; prices can change', async () => {
    const locked = await request(app)
      .patch(`/api/coaches/me/plans/${ctx.group.id}`)
      .set(ctx.COACH)
      .send({ schedule: [{ day: D2.day, start: '07:00' }] });
    expect(locked.status).toBe(409);
    expect(locked.body.error.message).toMatch(/has 1 student, so schedule can't change/);
    const price = await request(app)
      .patch(`/api/coaches/me/plans/${ctx.group.id}`)
      .set(ctx.COACH)
      .send({
        prices: [
          { months: 1, price: 2600 },
          { months: 3, price: 6999 },
        ],
        capacity: 2,
      });
    expect(price.status).toBe(200);
    expect(price.body.data.plan).toMatchObject({ capacity: 2, seatsLeft: 1 });
  });

  it('keeps trials off the batch time', async () => {
    const res = await request(app).get(`/api/coaches/${ctx.coach.id}/trial-times`);
    const day = res.body.data.days.find((d) => d.date === D2.date);
    const times = day.slots.map((slot) => slot.start);
    expect(times).not.toContain('05:30'); // a 60-min trial would run into the 06:00 batch
    expect(times).toContain('07:00');
  });
});

describe('paying the coach by hand', () => {
  it('the coach sees the commission; bank details are no longer collected', async () => {
    const res = await request(app).get('/api/coaches/me/payout').set(ctx.COACH);
    expect(res.body.data).toEqual({
      commissionPerStudentMonth: 300,
      trialCommissionPercent: 0,
      trialCommissionSource: 'default',
    });
    const put = await request(app).put('/api/coaches/me/payout').set(ctx.COACH).send({});
    expect(put.status).toBe(404);
  });

  it('an admin marks the coach share paid once', async () => {
    const owed = await request(app)
      .get(`/api/admin/coaching/plan-payments?transfer=none`)
      .set(ADMIN);
    expect(owed.body.data.payments.map((p) => p.id)).toContain(ctx.priyaPay.planPaymentId);

    const url = `/api/admin/coaching/plan-payments/${ctx.priyaPay.planPaymentId}/paid-offline`;
    const res = await request(app).post(url).set(ADMIN).send({ note: 'UPI ref 1234' });
    expect(res.status).toBe(200);
    expect(res.body.data.payment.transfer).toMatchObject({
      status: 'paid_offline',
      note: `UPI ref 1234 (by ${FAKE.ADMIN_UID})`,
      at: expect.any(String),
    });
    const again = await request(app).post(url).set(ADMIN).send({ note: 'again' });
    expect(again.status).toBe(409);
  });
});

describe('one-to-one plans', () => {
  it('the coach creates a one-to-one plan; free weekly slots skip the batch', async () => {
    const res = await request(app)
      .post('/api/coaches/me/plans')
      .set(ctx.COACH)
      .send({
        name: 'Personal coaching',
        sportId: SPORT,
        format: 'one_to_one',
        mode: 'venue',
        venueKey: 'other:test-plan-ground',
        sessionsPerWeek: 2,
        sessionMinutes: 60,
        prices: [{ months: 1, price: 6000 }],
      });
    expect(res.status).toBe(201);
    ctx.solo = res.body.data.plan;
    const slots = await request(app).get(`/api/coaches/${ctx.coach.id}/plans/${ctx.solo.id}/slots`);
    expect(slots.body.data).toMatchObject({ sessionsPerWeek: 2, sessionMinutes: 60 });
    const d2 = slots.body.data.days.find((d) => d.day === D2.day);
    expect(d2.times).not.toContain('06:00');
    expect(d2.times).not.toContain('05:30');
    expect(d2.times).toContain('07:00');
  });

  it('the customer picks weekly slots; a clash is refused', async () => {
    const clash = await enroll(RAHUL, ctx.solo.id, {
      slots: [
        { day: D2.day, start: '06:30' },
        { day: D3.day, start: '08:00' },
      ],
    });
    expect(clash.status).toBe(409);
    expect(clash.body.error.message).toMatch(/clashes with the batch "Morning batch"/);

    const res = await enroll(RAHUL, ctx.solo.id, {
      studentName: 'rahul',
      forWhom: 'self',
      studentAge: 30,
      skillLevel: 'intermediate',
      slots: [
        { day: D3.day, start: '08:00' },
        { day: D2.day, start: '08:00' },
      ],
    });
    expect(res.status).toBe(201);
    ctx.rahul = res.body.data;

    const taken = await enroll(MEERA, ctx.solo.id, {
      slots: [
        { day: D2.day, start: '08:30' },
        { day: D3.day, start: '10:00' },
      ],
    });
    expect(taken.status).toBe(409);
    expect(taken.body.error.message).toMatch(/one-to-one session with Rahul/);
  });

  it('the webhook confirms the payment; the coach share is owed', async () => {
    const paid = rzp.pay(ctx.rahul.payment.orderId);
    const hook = await webhook({
      event: 'payment.captured',
      payload: { payment: { entity: paid } },
    });
    expect(hook.status).toBe(200);
    expect(hook.body.data).toMatchObject({ status: 'fulfilled' });
    expect(await enrollmentOf(RAHUL, ctx.rahul.enrollment.id)).toMatchObject({ status: 'active' });
    const payments = await request(app)
      .get(`/api/admin/coaching/plan-payments?coachId=${ctx.coach.id}`)
      .set(ADMIN);
    expect(payments.body.data.payments.find((p) => p.razorpayPaymentId === paid.id)).toMatchObject({
      coachShare: 5700,
      transfer: { status: 'none' },
    });
  });
});

describe('renewal, failures and refunds', () => {
  it('a renewal moves the end date on', async () => {
    const before = await enrollmentOf(PRIYA, ctx.priyaEnrollment.id);
    const res = await request(app)
      .post(`/api/coaching/enrollments/${ctx.priyaEnrollment.id}/renew`)
      .set(PRIYA)
      .send({ months: 3 });
    expect(res.status).toBe(201);
    expect(res.body.data.payment).toMatchObject({ amount: 713898, holdExpiresAt: null });

    const declined = rzp.pay(res.body.data.payment.orderId, {
      status: 'failed',
      errorReason: 'Payment was declined by the bank',
    });
    const failed = await webhook({
      event: 'payment.failed',
      payload: { payment: { entity: declined } },
    });
    expect(failed.status).toBe(200);
    expect(messagesFor('plan_payment_failed')).toHaveLength(1);

    const { res: ok, paid } = await payPlan(res.body.data.payment);
    ctx.renewalPaid = paid.id;
    expect(ok.body.data.payment.status).toBe('fulfilled');
    const expectedEnd = endDateFor(addDays(before.endDate, 1), 3);
    expect((await enrollmentOf(PRIYA, ctx.priyaEnrollment.id)).endDate).toBe(expectedEnd);
  });

  it('a payment for a plan cancelled before paying is refunded in full', async () => {
    // Priya's second child, then cancelled before paying.
    const res = await enroll(PRIYA, ctx.group.id, { studentName: 'meera' });
    expect(res.status).toBe(201);
    const cancel = await request(app)
      .post(`/api/coaching/enrollments/${res.body.data.enrollment.id}/cancel`)
      .set(PRIYA);
    expect(cancel.body.data.enrollment.status).toBe('cancelled');

    const refundsBefore = rzp.refunds_.size;
    const { res: late, paid } = await payPlan(res.body.data.payment);
    expect(late.status).toBe(200);
    expect(late.body.data.payment).toMatchObject({ status: 'rejected' });
    const [refund] = newRefunds(refundsBefore);
    expect(refund).toMatchObject({
      payment_id: paid.id,
      amount: 265200, // ₹2,600 + ₹52 fee
      status: 'pending',
    });
    expect(messagesFor('plan_refunded')).toHaveLength(1);

    const hook = await webhook({
      event: 'refund.processed',
      payload: { refund: { entity: { ...refund, status: 'processed' } } },
    });
    expect(hook.status).toBe(200);
    const payments = await request(app)
      .get(`/api/admin/coaching/plan-payments?coachId=${ctx.coach.id}`)
      .set(ADMIN);
    const refunded = payments.body.data.payments.find((p) => p.razorpayPaymentId === paid.id);
    expect(refunded.refund).toMatchObject({ status: 'processed', amount: 2652 });
    expect(refunded.transfer.status).toBe('not_needed');
  });
});

describe('jobs', () => {
  it('sends a renewal reminder before the end and ends the plan after it', async () => {
    const rahul = (
      await request(app).get(`/api/coaching/enrollments/${ctx.rahul.enrollment.id}`).set(RAHUL)
    ).body.data.enrollment;
    const remindAt = new Date(`${addDays(rahul.endDate, -2)}T06:00:00Z`);
    const first = await enrollmentsService.runDueJobs({ now: remindAt, log: logger });
    expect(first.renewalReminders).toBeGreaterThanOrEqual(1);
    const again = await enrollmentsService.runDueJobs({ now: remindAt, log: logger });
    expect(again.renewalReminders).toBe(0);

    const after = await enrollmentsService.runDueJobs({
      now: new Date(`${addDays(rahul.endDate, 1)}T06:00:00Z`),
      log: logger,
    });
    expect(after.plansEnded).toBeGreaterThanOrEqual(1);
    const ended = await request(app)
      .get(`/api/coaching/enrollments/${ctx.rahul.enrollment.id}`)
      .set(RAHUL);
    expect(ended.body.data.enrollment.status).toBe('ended');
  });
});

describe('sessions, make-ups and cancelling (chunk 3b)', () => {
  const D9 = dayPlus(9); // same weekday as D2, a week later
  const regularId = (date) => `g_${ctx.group.id}_${date}_0600`;

  it('the coach sees the batch sessions with the student', async () => {
    const res = await request(app)
      .get(`/api/coaches/me/sessions?from=${D2.date}&to=${D9.date}`)
      .set(ctx.COACH);
    expect(res.status).toBe(200);
    const batch = res.body.data.sessions.filter((s) => s.plan.id === ctx.group.id);
    expect(batch.map((s) => s.date)).toEqual([D2.date, D9.date]);
    expect(batch[0]).toMatchObject({
      id: regularId(D2.date),
      status: 'upcoming',
      kind: 'regular',
      students: [{ enrollmentId: ctx.priyaEnrollment.id, name: 'Aarav', attendance: null }],
    });
  });

  it('attendance is marked once the session has started', async () => {
    const early = await request(app)
      .post(`/api/coaches/me/sessions/${regularId(D2.date)}/attendance`)
      .set(ctx.COACH)
      .send({ attendance: [{ enrollmentId: ctx.priyaEnrollment.id, status: 'absent' }] });
    expect(early.status).toBe(409);
    expect(early.body.error.message).toBe('Attendance can be marked once the session has started.');

    const session = await sessionsService.markAttendance(
      ctx.coach.uid,
      regularId(D2.date),
      [{ enrollmentId: ctx.priyaEnrollment.id, status: 'absent' }],
      fromIst(D2.date, '07:05'),
    );
    expect(session).toMatchObject({ status: 'held', students: [{ attendance: 'absent' }] });
  });

  it('a session the coach misses is owed as a make-up, and the student is told', async () => {
    state.whatsapp.splice(0);
    const res = await request(app)
      .post(`/api/coaches/me/sessions/${regularId(D9.date)}/missed`)
      .set(ctx.COACH)
      .send({ reason: 'Tournament duty' });
    expect(res.status).toBe(200);
    expect(res.body.data.session.status).toBe('coach_missed');
    expect(messagesFor('plan_session_cancelled')).toHaveLength(1);
    expect(messagesFor('plan_session_cancelled')[0].message).toMatch(/Tournament duty/);

    const mine = await request(app)
      .get(`/api/coaching/enrollments/${ctx.priyaEnrollment.id}/sessions`)
      .set(PRIYA);
    expect(mine.body.data.stats).toMatchObject({
      sessionsHeld: 1,
      sessionsAttended: 0,
      makeupsOwed: 1,
    });
    const statuses = Object.fromEntries(mine.body.data.sessions.map((s) => [s.date, s.status]));
    expect(statuses[D2.date]).toBe('absent');
    expect(statuses[D9.date]).toBe('coach_missed');
  });

  it('the coach schedules the make-up at a free time; trials stay off it', async () => {
    const clash = await request(app)
      .post('/api/coaches/me/makeups')
      .set(ctx.COACH)
      .send({ makeupFor: regularId(D9.date), date: D9.date, start: '06:00' });
    expect(clash.status).toBe(409); // the batch itself still holds that time

    state.whatsapp.splice(0);
    const res = await request(app)
      .post('/api/coaches/me/makeups')
      .set(ctx.COACH)
      .send({ makeupFor: regularId(D9.date), date: D9.date, start: '12:00' });
    expect(res.status).toBe(201);
    expect(res.body.data.session).toMatchObject({
      kind: 'makeup',
      status: 'scheduled',
      makeupFor: regularId(D9.date),
    });
    expect(messagesFor('plan_makeup_scheduled')).toHaveLength(1);

    const twice = await request(app)
      .post('/api/coaches/me/makeups')
      .set(ctx.COACH)
      .send({ makeupFor: regularId(D9.date), date: D9.date, start: '14:00' });
    expect(twice.status).toBe(409);

    const mine = await request(app)
      .get(`/api/coaching/enrollments/${ctx.priyaEnrollment.id}/sessions`)
      .set(PRIYA);
    expect(mine.body.data.stats.makeupsOwed).toBe(0);

    const trials = await request(app).get(`/api/coaches/${ctx.coach.id}/trial-times`);
    const day = trials.body.data.days.find((d) => d.date === D9.date);
    const times = day.slots.map((slot) => slot.start);
    expect(times).not.toContain('12:00'); // the make-up session
    expect(times).toContain('14:00');
  });

  it('cancelling with low attendance refunds 50% of a month and the renewal in full', async () => {
    const preview = await request(app)
      .get(`/api/coaching/enrollments/${ctx.priyaEnrollment.id}/cancel-preview`)
      .set(PRIYA);
    expect(preview.status).toBe(200);
    expect(preview.body.data.preview).toMatchObject({
      attendancePercent: 0,
      sessionsHeld: 1,
      rule: { eligible: true, refundPercent: 50, attendanceBelowPercent: 40 },
      refunds: [
        { part: 'current', amount: 1250 }, // 50% of ₹2,500
        { part: 'future', amount: 6999 }, // the 3-month renewal has not started
      ],
      refundTotal: 8249,
    });

    state.whatsapp.splice(0);
    const refundsBefore = rzp.refunds_.size;
    const res = await request(app)
      .post(`/api/coaching/enrollments/${ctx.priyaEnrollment.id}/cancel`)
      .set(PRIYA);
    expect(res.status).toBe(200);
    expect(res.body.data.enrollment).toMatchObject({
      status: 'cancelled',
      canCancel: false,
      cancelSummary: {
        attendancePercent: 0,
        sessionsHeld: 1,
        sessionsAttended: 0,
        refundTotal: 8249,
      },
    });
    expect(newRefunds(refundsBefore).map((r) => [r.payment_id, r.amount])).toEqual([
      [ctx.priyaPaid, 125000],
      [ctx.renewalPaid, 699900],
    ]);
    expect(messagesFor('plan_cancelled')[0].message).toMatch(/₹8,249 will be refunded/);
    expect(messagesFor('plan_student_left_coach')).toHaveLength(1);

    const payments = await request(app)
      .get(`/api/admin/coaching/plan-payments?coachId=${ctx.coach.id}`)
      .set(ADMIN);
    const first = payments.body.data.payments.find((p) => p.razorpayPaymentId === ctx.priyaPaid);
    // Commission is not returned: the refund comes out of the coach's share. The first payment
    // was already paid to the coach (recover by hand); the renewal's share was not (reduced).
    expect(first).toMatchObject({
      refund: { status: 'initiated', amount: 1250 },
      coachRefund: { status: 'manual', amount: 1250, note: expect.stringMatching(/recover/) },
    });
    const renewal = payments.body.data.payments.find(
      (p) => p.razorpayPaymentId === ctx.renewalPaid,
    );
    expect(renewal).toMatchObject({
      coachShare: 0,
      transfer: { status: 'not_needed' },
      coachRefund: { status: 'reduced', amount: 6099 },
    });

    // The seat is free again.
    const listing = await request(app).get(`/api/coaches/${ctx.coach.id}/plans`);
    expect(listing.body.data.plans.find((p) => p.id === ctx.group.id).seatsLeft).toBe(2);
  });
});
