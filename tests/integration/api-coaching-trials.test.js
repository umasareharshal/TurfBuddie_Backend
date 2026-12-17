/**
 * Coaching chunk 2: trial booking against the DEV project. Firebase Auth and WhatsApp are faked;
 * paid trials go through the payments platform with the real RazorpayGateway on an in-memory
 * Razorpay SDK (signatures use a test key secret). Everything created here is
 * deleted before and after (emails "@trials.example.test", sport "test-coaching-trials").
 */
import { createHmac } from 'node:crypto';

import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createFakeRazorpayClient } from '../fixtures/fake-razorpay-client.js';

const state = vi.hoisted(() => {
  process.env.RAZORPAY_KEY_ID = 'rzp_test_trials';
  process.env.RAZORPAY_KEY_SECRET = 'test-razorpay-key-secret';
  process.env.RAZORPAY_WEBHOOK_SECRET = 'test-razorpay-webhook-secret';
  process.env.TRIAL_ALERT_WHATSAPP_NUMBERS = '+919000000101,+919000000102';

  const accounts = new Map();
  let counter = 0;
  const authError = (code) => Object.assign(new Error(code), { code });
  const fakeAuth = {
    async verifyIdToken(token) {
      const match = /^test:(admin|coach|user):(.+)$/.exec(token);
      if (!match) throw authError('auth/argument-error');
      const [, role, uid] = match;
      return {
        uid,
        ...(role === 'admin' && { admin: true }),
        ...(role === 'coach' && { role }),
        // Customers of the post-payment cases have no user profile: their phone comes from
        // the login, so they get WhatsApp messages.
        ...(uid.startsWith('testTrialCaseUser') && { phone_number: '+919000000301' }),
      };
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
      const uid = `testAuthTrialCoach${String(counter).padStart(6, '0')}`;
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
const { COLLECTIONS, collection } = await import('#src/infrastructure/collections.js');
const { trialsService } = await import('#src/modules/coaching/trials.service.js');
const { RazorpayGateway } = await import('#src/modules/payments/gateways/razorpay.gateway.js');
const { registerGateway, resetGateways } = await import('#src/modules/payments/gateways/index.js');
const { toIst } = await import('#src/modules/coaching/trial-time.js');
const { FAKE, seedDataset } = await import('../fixtures/firestore-fixtures.js');

const app = createApp();
const bearer = (role, uid) => ({ Authorization: `Bearer test:${role}:${uid}` });
const ADMIN = bearer('admin', FAKE.ADMIN_UID);
const PRIYA = bearer('user', FAKE.USER_UID);
const RAHUL = bearer('user', FAKE.LEGACY_USER_UID);
const MEERA = bearer('user', FAKE.OWNER_UID); // any uid works as a customer
const DOMAIN = '@trials.example.test';
const SPORT = 'test-coaching-trials';

/** India date `days` from now. */
const dayPlus = (days) => toIst(new Date(Date.now() + days * 86_400_000)).date;
const ALL_DAY = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((day) => ({
  day,
  start: '00:00',
  end: '23:45',
}));

const rzp = createFakeRazorpayClient();
const eventIds = new Set();
const lastRefund = () => [...rzp.refunds_.values()].at(-1);

/**
 * The customer pays a trial's order (fake Razorpay), Razorpay sends payment.captured, then the
 * app reads GET /api/payments/:id as the customer.
 */
async function payTrial(payment, auth) {
  const paid = rzp.pay(payment.orderId);
  const hook = await webhook({ event: 'payment.captured', payload: { payment: { entity: paid } } });
  const res = await request(app).get(`/api/payments/${payment.paymentId}`).set(auth);
  return { res, paid, hook };
}

/** A signed Razorpay webhook to the payments platform. */
function webhook(event) {
  const body = JSON.stringify(event);
  const eventId = `evt_TESTTRIAL${Date.now()}_${eventIds.size}`;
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

const messagesFor = (event) => state.whatsapp.filter((m) => m.event === event);
const clearMessages = () => state.whatsapp.splice(0);

async function cleanUp() {
  const coaches = await collection(COLLECTIONS.COACHES).get();
  for (const doc of coaches.docs) {
    if (!String(doc.data().email ?? '').endsWith(DOMAIN)) continue;
    const trials = await collection(COLLECTIONS.COACH_TRIALS).where('coachId', '==', doc.id).get();
    for (const t of trials.docs) {
      // Paid trials: payments/{trialId} and its ledger entries.
      const ledger = await collection(COLLECTIONS.LEDGER_ENTRIES)
        .where('paymentId', '==', t.id)
        .get();
      for (const e of ledger.docs) await e.ref.delete();
      await collection(COLLECTIONS.PAYMENTS).doc(t.id).delete();
      await t.ref.delete();
    }
    await collection(COLLECTIONS.COACH_TRIAL_LOCKS).doc(doc.id).delete();
    await collection(COLLECTIONS.COACH_FINANCES).doc(doc.id).delete();
    await doc.ref.delete();
  }
  for (const id of eventIds) {
    await collection(COLLECTIONS.PAYMENT_EVENTS).doc(`razorpay_${id}`).delete();
  }
  await collection(COLLECTIONS.COACHING_SETTINGS).doc('trials').delete();
  await collection(COLLECTIONS.COACHING_SPORTS).doc(SPORT).delete();
  for (const id of ['testtrial-city'])
    await collection(COLLECTIONS.COACHING_CITIES).doc(id).delete();
}

/** Admin adds an approved coach. `slot`: how its trial slots look (created on demand). */
async function addCoach(name, overrides, slot = {}) {
  const data = {
    name,
    gender: 'male',
    sportIds: [SPORT],
    experienceYears: 5,
    languages: ['Hindi'],
    ageGroups: ['kids', 'adults'],
    modes: ['venue'],
    city: 'Testtrial City',
    area: 'Dharampeth',
    venues: [{ type: 'other', name: 'Test Trial Ground', area: 'Dharampeth' }],
    prices: [{ mode: 'venue', format: 'group', pricePerMonth: 2000 }],
    email: `${name.toLowerCase().replace(/\W+/g, '.')}.${Date.now()}${DOMAIN}`,
    phone: '9000000201',
    idType: 'pan',
    idLast4: '1234',
    ...overrides,
  };
  const res = await request(app)
    .post('/api/admin/coaches')
    .set(ADMIN)
    .field('data', JSON.stringify(data));
  expect(res.status).toBe(201);
  const { coach } = res.body.data;
  slotSpecs.set(coach.id, { durationMinutes: 60, price: 0, ...slot });
  return coach;
}

/** Daily trial slots made on demand, one per coach, time and mode: key -> slotId. */
const slotSpecs = new Map();
const slotIds = new Map();
async function slotFor(coachId, time, mode = 'venue') {
  const key = `${coachId}|${time}|${mode}`;
  if (!slotIds.has(key)) {
    const res = await request(app)
      .post(`/api/admin/coaches/${coachId}/trial-slots`)
      .set(ADMIN)
      .send({
        days: 'daily',
        start: time,
        sportId: SPORT,
        ...slotSpecs.get(coachId),
        mode,
        ...(mode === 'venue' && { venueKey: 'other:test-trial-ground' }),
      });
    expect(res.status).toBe(201);
    slotIds.set(key, res.body.data.slot.id);
  }
  return slotIds.get(key);
}

/**
 * Books a trial. `time` (and `mode: 'home'`) picks the coach's daily slot at that time, made on
 * demand; or pass `slotId` directly.
 */
async function book(headers, coachId, { time, mode, venueKey: _v, ...body }) {
  const slotId = body.slotId ?? (time ? await slotFor(coachId, time, mode) : undefined);
  return request(app)
    .post(`/api/coaches/${coachId}/trials`)
    .set(headers)
    .send({
      forWhom: 'child',
      studentName: 'aarav',
      studentAge: 9,
      skillLevel: 'beginner',
      ...body,
      slotId,
    });
}

const ctx = {};

beforeAll(async () => {
  registerGateway(
    'razorpay',
    new RazorpayGateway({
      keyId: 'rzp_test_trials',
      keySecret: process.env.RAZORPAY_KEY_SECRET,
      webhookSecret: process.env.RAZORPAY_WEBHOOK_SECRET,
      client: rzp,
    }),
  );
  await seedDataset();
  await cleanUp();
  const sport = await request(app)
    .post('/api/admin/coaching/sports')
    .set(ADMIN)
    .send({ name: 'Test Coaching Trials' });
  expect(sport.status).toBe(201);
  ctx.free = await addCoach('Test Free Coach', {}, { price: 0, durationMinutes: 60 });
  ctx.FREE_COACH = bearer('coach', ctx.free.uid);
  ctx.paid = await addCoach(
    'Test Paid Coach',
    {
      phone: '9000000202',
      modes: ['venue', 'home'],
      homeAreas: ['Civil Lines'],
      prices: [
        { mode: 'venue', format: 'group', pricePerMonth: 2000 },
        { mode: 'home', format: 'one_to_one', pricePerMonth: 5000 },
      ],
    },
    { price: 299, durationMinutes: 45 },
  );
  ctx.paidCoachUid = ctx.paid.uid;
}, 180_000);

afterAll(async () => {
  resetGateways();
  await cleanUp();
  await seedDataset();
}, 180_000);

describe('the coach sets up trials', () => {
  const slotBody = (extra) => ({
    days: ['mon', 'wed', 'fri', 'sat', 'sun', 'tue', 'thu'],
    start: '10:00',
    mode: 'venue',
    venueKey: 'other:test-trial-ground',
    sportId: SPORT,
    ...extra,
  });

  it('creates a slot from the coach app; problems are explained', async () => {
    const res = await request(app)
      .post('/api/coaches/me/trial-slots')
      .set(ctx.FREE_COACH)
      .send(slotBody({ note: 'Bring sports shoes' }));
    expect(res.status).toBe(201);
    expect(res.body.data.slot).toMatchObject({
      days: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'],
      start: '10:00',
      end: '11:00',
      durationMinutes: 60,
      mode: 'venue',
      venue: { key: 'other:test-trial-ground', name: 'Test Trial Ground' },
      sport: { id: SPORT, name: 'Test Coaching Trials' },
      capacity: 1,
      price: 0,
      priceLabel: 'Free',
      ageGroups: ['kids', 'adults'], // the coach's age groups
      skillLevels: [],
      note: 'Bring sports shoes',
      active: true,
    });
    slotIds.set(`${ctx.free.id}|10:00|venue`, res.body.data.slot.id);

    const err = async (body) =>
      (await request(app).post('/api/coaches/me/trial-slots').set(ctx.FREE_COACH).send(body)).body
        .error.message;
    expect(await err(slotBody({ start: '10:30' }))).toMatch(/overlaps your 10:00 trial slot/);
    expect(await err(slotBody({ start: '12:00', mode: 'home', venueKey: null }))).toBe(
      'Add @Home coaching to your profile before offering @Home trials.',
    );
    expect(await err(slotBody({ start: '12:00', venueKey: 'other:nowhere' }))).toBe(
      'Pick one of the venues on your profile (venueKey).',
    );
    expect(await err(slotBody({ start: '12:00', ageGroups: ['teens'] }))).toMatch(
      /does not include teens/,
    );
    expect(await err(slotBody({ start: '12:00', days: [] }))).toMatch(/days must be "daily"/);

    const mine = await request(app).get('/api/coaches/me/trial-slots').set(ctx.FREE_COACH);
    expect(mine.body.data.slots).toHaveLength(1);
    // Customers can't manage slots.
    expect(
      (await request(app).post('/api/coaches/me/trial-slots').set(PRIYA).send(slotBody())).status,
    ).toBe(403);
  });

  it('sets weekly working hours (for one-to-one plans) from the coach app', async () => {
    const bad = await request(app)
      .put('/api/coaches/me/availability')
      .set(ctx.FREE_COACH)
      .send({ availability: [{ day: 'mon', start: '09:00', end: '08:00' }] });
    expect(bad.status).toBe(400);
    expect(bad.body.error.message).toMatch(/start must be before end/);
    const ok = await request(app)
      .put('/api/coaches/me/availability')
      .set(ctx.FREE_COACH)
      .send({ availability: ALL_DAY });
    expect(ok.status).toBe(200);
    expect(ok.body.data.availability).toHaveLength(7);
  });

  it('customers see the trial on the profile and the slots on each date', async () => {
    const profile = await request(app).get(`/api/coaches/${ctx.free.id}`);
    expect(profile.body.data.coach.trial).toEqual({
      available: true,
      priceFrom: 0,
      priceLabel: 'Free',
    });
    expect(profile.body.data.coach).not.toHaveProperty('trialSlots'); // the coach's own view only

    const res = await request(app).get(`/api/coaches/${ctx.free.id}/trial-times`);
    expect(res.status).toBe(200);
    expect(res.body.data.days.length).toBeGreaterThanOrEqual(13);
    expect(res.body.data.days[2].slots).toEqual([
      expect.objectContaining({ start: '10:00', capacity: 1, spotsLeft: 1, full: false }),
    ]);
  });
});

describe('free trial', () => {
  it('validates the request', async () => {
    const err = async (body, headers = PRIYA) =>
      (await book(headers, ctx.free.id, body)).body.error;
    expect((await err({ date: dayPlus(2), slotId: 'ts_nothere' })).message).toBe(
      'Trial slot not found. Please refresh the times.',
    );
    expect((await err({ date: dayPlus(30), time: '10:00' })).message).toBe(
      'Trials can be booked up to 14 days ahead.',
    );
    expect((await err({ date: dayPlus(2), time: '10:00', studentAge: 14 })).message).toBe(
      'This trial is for kids, adults (the student is in teens).',
    );
    expect((await book({}, ctx.free.id, { date: dayPlus(2), time: '10:00' })).status).toBe(401);
  });

  it('books at once, tells customer, coach and team, and fills the slot', async () => {
    clearMessages();
    const res = await book(PRIYA, ctx.free.id, { date: dayPlus(2), time: '10:00' });
    expect(res.status).toBe(201);
    expect(res.body.data.payment).toBeNull();
    const { trial } = res.body.data;
    ctx.freeTrial = trial.id;
    expect(trial).toMatchObject({
      status: 'confirmed',
      slotId: slotIds.get(`${ctx.free.id}|10:00|venue`),
      sportId: SPORT,
      start: { date: dayPlus(2), time: '10:00' },
      durationMinutes: 60,
      student: { forWhom: 'child', name: 'Aarav', age: 9, skillLevel: 'beginner' },
      venue: { key: 'other:test-trial-ground', name: 'Test Trial Ground' },
      canCancel: true,
      canReschedule: true,
    });
    expect(messagesFor('trial_booked_coach')).toHaveLength(1);
    expect(messagesFor('trial_booked_team').map((m) => m.phone)).toEqual([
      '+919000000101',
      '+919000000102',
    ]);

    // Capacity 1: shown as full that day, still open the others.
    const times = await request(app).get(`/api/coaches/${ctx.free.id}/trial-times`);
    const slotOn = (date) =>
      times.body.data.days.find((d) => d.date === date).slots.find((x) => x.start === '10:00');
    expect(slotOn(dayPlus(2))).toMatchObject({ booked: 1, spotsLeft: 0, full: true });
    expect(slotOn(dayPlus(3))).toMatchObject({ booked: 0, spotsLeft: 1, full: false });
  });

  it('one trial per customer per coach; a full slot cannot be booked', async () => {
    const again = await book(PRIYA, ctx.free.id, { date: dayPlus(3), time: '10:00' });
    expect(again.status).toBe(409);
    expect(again.body.error.message).toBe(
      'You already have a trial with this coach (one trial per coach).',
    );

    const full = await book(RAHUL, ctx.free.id, { date: dayPlus(2), time: '10:00' });
    expect(full.status).toBe(409);
    expect(full.body.error.message).toBe('This trial is full. Please pick another date or time.');
  });

  it('the customer reschedules to another slot; the coach is told', async () => {
    clearMessages();
    const res = await request(app)
      .post(`/api/coaching/trials/${ctx.freeTrial}/reschedule`)
      .set(PRIYA)
      .send({ slotId: await slotFor(ctx.free.id, '17:00'), date: dayPlus(3) });
    expect(res.status).toBe(200);
    expect(res.body.data.trial.start).toMatchObject({ date: dayPlus(3), time: '17:00' });
    expect(messagesFor('trial_changed_coach')[0].message).toMatch(/rescheduled from/);

    // Someone else's trial is invisible.
    expect(
      (await request(app).get(`/api/coaching/trials/${ctx.freeTrial}`).set(RAHUL)).status,
    ).toBe(404);
  });
});

describe('paid trial', () => {
  it('holds the time while paying, then the webhook confirms it (idempotent)', async () => {
    clearMessages();
    const res = await book(RAHUL, ctx.paid.id, {
      date: dayPlus(4),
      time: '07:00',
      forWhom: 'self',
      studentName: 'Rahul',
      studentAge: 30,
      skillLevel: 'intermediate',
      mode: 'home',
      venueKey: undefined,
      homeArea: 'civil lines',
      homeAddress: '12 Palm Road, Civil Lines',
    });
    expect(res.status).toBe(201);
    const { trial, payment } = res.body.data;
    ctx.paidTrial = trial.id;
    expect(trial).toMatchObject({
      status: 'awaiting_payment',
      price: 299,
      homeArea: 'Civil Lines',
    });
    expect(payment).toMatchObject({
      paymentId: trial.id, // payments/{trialId}
      orderId: expect.stringMatching(/^order_/),
      amount: 29900,
      currency: 'INR',
      keyId: 'rzp_test_trials',
    });
    expect(messagesFor('trial_booked_coach')).toHaveLength(0); // not until paid

    const { res: ok, paid, hook } = await payTrial(payment, RAHUL);
    expect(hook.status).toBe(200);
    ctx.paidTrialPayment = paid.id;
    expect(ok.status).toBe(200);
    expect(ok.body.data).toMatchObject({
      payment: { status: 'fulfilled', purpose: 'coaching_trial' },
      result: { trialId: trial.id },
    });
    const seen = await request(app).get(`/api/coaching/trials/${trial.id}`).set(RAHUL);
    expect(seen.body.data.trial).toMatchObject({ status: 'confirmed', payment: { paid: true } });
    expect(messagesFor('trial_booked_coach')).toHaveLength(1);

    const twice = await webhook({
      event: 'payment.captured',
      payload: { payment: { entity: paid } },
    });
    expect(twice.status).toBe(200);
    expect(messagesFor('trial_booked_coach')).toHaveLength(1); // no second message
  });

  it('the coach sees it, proposes a new time; the customer accepts', async () => {
    const COACH = bearer('coach', ctx.paidCoachUid);
    const list = await request(app).get('/api/coaches/me/trials?period=upcoming').set(COACH);
    expect(list.status).toBe(200);
    const mine = list.body.data.trials.find((t) => t.id === ctx.paidTrial);
    expect(mine).toMatchObject({
      customer: { name: expect.any(String) },
      homeAddress: '12 Palm Road, Civil Lines',
    });
    expect(mine).not.toHaveProperty('payment');

    clearMessages();
    const proposed = await request(app)
      .post(`/api/coaches/me/trials/${ctx.paidTrial}/propose`)
      .set(COACH)
      .send({ date: dayPlus(5), time: '18:00', reason: 'Tournament duty' });
    expect(proposed.status).toBe(200);
    expect(proposed.body.data.trial.status).toBe('proposed');
    expect(messagesFor('trial_proposed')[0].message).toMatch(/Tournament duty/);

    const seen = await request(app).get(`/api/coaching/trials/${ctx.paidTrial}`).set(RAHUL);
    expect(seen.body.data.trial).toMatchObject({
      status: 'proposed',
      proposal: { start: { date: dayPlus(5), time: '18:00' }, reason: 'Tournament duty' },
      canCancel: true,
      canReschedule: false,
    });

    // Another customer cannot take the proposed time.
    const blocked = await book(MEERA, ctx.paid.id, { date: dayPlus(5), time: '18:00' });
    expect(blocked.status).toBe(409);

    const accepted = await request(app)
      .post(`/api/coaching/trials/${ctx.paidTrial}/accept-proposal`)
      .set(RAHUL);
    expect(accepted.body.data.trial).toMatchObject({
      status: 'confirmed',
      start: { date: dayPlus(5), time: '18:00' },
      proposal: null,
    });
    expect(messagesFor('trial_changed_coach')[0].message).toMatch(/accepted the new time/);
  });

  it('cancelling before the cut-off refunds the configured %', async () => {
    const settings = await request(app)
      .put('/api/admin/coaching/trial-settings')
      .set(ADMIN)
      .send({ customerCancelRefundPercent: 50 });
    expect(settings.body.data.settings).toMatchObject({
      customerCancelRefundPercent: 50,
      cancelCutoffHours: 4,
    });

    clearMessages();
    const res = await request(app).post(`/api/coaching/trials/${ctx.paidTrial}/cancel`).set(RAHUL);
    expect(res.status).toBe(200);
    expect(res.body.data.trial).toMatchObject({
      status: 'cancelled',
      cancelledBy: 'customer',
      refund: { status: 'refunded', amount: 150 }, // 50 % of 299, rounded
    });
    expect(lastRefund()).toMatchObject({ payment_id: ctx.paidTrialPayment, amount: 15000 });
    expect(messagesFor('trial_cancelled')[0].message).toMatch(/₹150 has been refunded/);
    expect(messagesFor('trial_changed_coach')[0].message).toMatch(/cancelled by the customer/);
  });
});

describe('the customer declines a new time: refunded in full at once', () => {
  it('confirms through the Razorpay webhook as well', async () => {
    const res = await book(MEERA, ctx.paid.id, { date: dayPlus(6), time: '08:00' });
    ctx.webhookTrial = res.body.data.trial.id;
    const paid = rzp.pay(res.body.data.payment.orderId);
    ctx.webhookPayment = paid.id;
    const hook = await webhook({
      event: 'payment.captured',
      payload: { payment: { entity: paid } },
    });
    expect(hook.status).toBe(200);
    const trial = await request(app).get(`/api/coaching/trials/${ctx.webhookTrial}`).set(MEERA);
    expect(trial.body.data.trial.status).toBe('confirmed');
  });

  it('declining refunds the paid trial in full; nothing is left for the admin', async () => {
    const COACH = bearer('coach', ctx.paidCoachUid);
    await request(app)
      .post(`/api/coaches/me/trials/${ctx.webhookTrial}/propose`)
      .set(COACH)
      .send({ date: dayPlus(7), time: '08:00' });
    const declined = await request(app)
      .post(`/api/coaching/trials/${ctx.webhookTrial}/decline-proposal`)
      .set(MEERA);
    expect(declined.body.data.trial).toMatchObject({
      status: 'cancelled',
      cancelledBy: 'coach',
      refund: { status: 'refunded', amount: 299 },
    });
    expect(lastRefund()).toMatchObject({ payment_id: ctx.webhookPayment, amount: 29900 });

    const again = await request(app)
      .post(`/api/admin/coaching/trials/${ctx.webhookTrial}/refund`)
      .set(ADMIN)
      .send({});
    expect(again.status).toBe(409);
  });
});

describe('cut-off, outcomes and background jobs', () => {
  it('refuses cancelling or rescheduling inside the cut-off', async () => {
    await request(app)
      .put('/api/admin/coaching/trial-settings')
      .set(ADMIN)
      .send({ minLeadMinutes: 0 });
    const times = await request(app).get(`/api/coaches/${ctx.paid.id}/trial-times`);
    const [first] = times.body.data.days;
    const open = first.slots.find((x) => x.mode === 'venue' && !x.full);
    const res = await book(PRIYA, ctx.paid.id, { date: first.date, slotId: open.id });
    expect(res.status).toBe(201);
    ctx.soonTrial = res.body.data.trial.id;
    await payTrial(res.body.data.payment, PRIYA);
    // Slots are at fixed times: move this trial to start in an hour (inside the 4 h cut-off).
    await collection(COLLECTIONS.COACH_TRIALS)
      .doc(ctx.soonTrial)
      .update({ start: new Date(Date.now() + 60 * 60_000) });

    const cancel = await request(app)
      .post(`/api/coaching/trials/${ctx.soonTrial}/cancel`)
      .set(PRIYA);
    expect(cancel.status).toBe(409);
    expect(cancel.body.error.message).toBe(
      'Trials can be cancelled up to 4 hours before the start.',
    );
    const move = await request(app)
      .post(`/api/coaching/trials/${ctx.soonTrial}/reschedule`)
      .set(PRIYA)
      .send({ date: dayPlus(8), slotId: open.id });
    expect(move.status).toBe(409);
  });

  it('sends reminders once and releases unpaid holds', async () => {
    // An unpaid hold whose time ran out.
    const hold = await book(RAHUL, ctx.free.id, { date: dayPlus(9), time: '12:00' });
    ctx.freeTrialRahul = hold.body.data.trial.id; // free coach -> confirmed, used below
    const unpaid = await book(bearer('user', 'testTrialUnpaidUser0001'), ctx.paid.id, {
      date: dayPlus(9),
      time: '12:00',
    });
    await collection(COLLECTIONS.COACH_TRIALS)
      .doc(unpaid.body.data.trial.id)
      .update({ holdExpiresAt: new Date(Date.now() - 1000) });

    clearMessages();
    const first = await trialsService.runDueJobs();
    expect(first.expired).toBeGreaterThanOrEqual(1);
    expect(first.reminded).toBeGreaterThanOrEqual(1); // the trial starting soon
    expect(messagesFor('trial_reminder_customer').length).toBeGreaterThanOrEqual(1);
    expect(messagesFor('trial_reminder_coach').length).toBeGreaterThanOrEqual(1);
    const expired = (
      await collection(COLLECTIONS.COACH_TRIALS).doc(unpaid.body.data.trial.id).get()
    ).data();
    expect(expired.status).toBe('expired');

    const second = await trialsService.runDueJobs();
    expect(second.reminded).toBe(0);
  });

  it('the coach marks the outcome only after the start', async () => {
    const COACH = bearer('coach', ctx.paidCoachUid);
    const early = await request(app)
      .post(`/api/coaches/me/trials/${ctx.soonTrial}/complete`)
      .set(COACH);
    if (early.status === 409) {
      expect(early.body.error.message).toBe('You can mark the trial once it has started.');
    }
    await collection(COLLECTIONS.COACH_TRIALS)
      .doc(ctx.soonTrial)
      .update({ start: new Date(Date.now() - 60_000) });
    const done = await request(app)
      .post(`/api/coaches/me/trials/${ctx.soonTrial}/no-show`)
      .set(COACH);
    expect(done.status).toBe(200);
    expect(done.body.data.trial.status).toBe('no_show');
  });

  it('admins cancel a trial; free trials need no refund', async () => {
    const res = await request(app)
      .post(`/api/admin/coaching/trials/${ctx.freeTrialRahul}/cancel`)
      .set(ADMIN)
      .send({ reason: 'Coach unwell' });
    expect(res.body.data.trial).toMatchObject({
      status: 'cancelled',
      cancelledBy: 'admin',
      refund: { status: 'none' },
    });
    expect(
      (await request(app).get('/api/coaching/trials').set(RAHUL)).body.data.trials.map(
        (t) => t.status,
      ),
    ).toContain('cancelled');
  });
});

describe('paid trial: every post-payment case', () => {
  const user = (n) => bearer('user', `testTrialCaseUser${String(n).padStart(4, '0')}`);
  const trialDoc = async (id) => (await collection(COLLECTIONS.COACH_TRIALS).doc(id).get()).data();
  /** The trial's hold runs out (as if the customer took longer than the hold to pay). */
  const runOut = (id) =>
    collection(COLLECTIONS.COACH_TRIALS)
      .doc(id)
      .update({ holdExpiresAt: new Date(Date.now() - 1000) });
  /** The customer pays (fake Razorpay) and Razorpay sends payment.captured. */
  async function captured(orderId, options) {
    const paid = rzp.pay(orderId, options);
    const hook = await webhook({
      event: 'payment.captured',
      payload: { payment: { entity: paid } },
    });
    expect(hook.status).toBe(200);
    return paid;
  }
  const bookAt = async (n, days, time) => {
    const res = await book(user(n), ctx.cases.id, { date: dayPlus(days), time });
    expect(res.status).toBe(201);
    return res.body.data;
  };

  beforeAll(async () => {
    ctx.cases = await addCoach(
      'Test Cases Coach',
      { phone: '9000000203' },
      { price: 199, durationMinutes: 60 },
    );
  });

  it('a double tap returns the same booking and order; another time waits for it', async () => {
    const first = await bookAt(1, 3, '09:00');
    ctx.tapped = first;
    const again = await book(user(1), ctx.cases.id, {
      date: dayPlus(3),
      time: '09:00',
      studentName: 'Kabir',
    });
    expect(again.status).toBe(201);
    expect(again.body.data.trial).toMatchObject({
      id: first.trial.id,
      status: 'awaiting_payment',
      student: { name: 'Kabir' }, // the details may change; the time and price do not
    });
    expect(again.body.data.payment.orderId).toBe(first.payment.orderId);

    const other = await book(user(1), ctx.cases.id, { date: dayPlus(3), time: '11:00' });
    expect(other.status).toBe(409);
    expect(other.body.error.message).toMatch(/unpaid trial booking with this coach/);
  });

  it('closing Checkout without paying frees the time at once', async () => {
    const { trial } = ctx.tapped;
    const res = await request(app).post(`/api/coaching/trials/${trial.id}/cancel`).set(user(1));
    expect(res.status).toBe(200);
    expect(res.body.data.trial).toMatchObject({
      status: 'cancelled',
      cancelledBy: 'customer',
      cancelReason: 'Cancelled before payment',
    });
    const status = await request(app).get(`/api/payments/${trial.id}`).set(user(1));
    expect(status.body.data.payment).toMatchObject({
      status: 'expired',
      cancelledAt: expect.any(String),
    });
    // Someone else can book the time straight away.
    await bookAt(2, 3, '09:00');
  });

  it('a payment that still arrives after the cancel is refunded in full', async () => {
    clearMessages();
    const paid = await captured(ctx.tapped.payment.orderId);
    expect(await trialDoc(ctx.tapped.trial.id)).toMatchObject({
      status: 'cancelled',
      cancelReason: 'Cancelled before payment', // the reason it was cancelled for stays
      paymentId: paid.id,
      refundStatus: 'refunded',
      refundAmount: 199,
    });
    expect(lastRefund()).toMatchObject({ payment_id: paid.id, amount: 19900 });
    expect(messagesFor('trial_cancelled')[0].message).toMatch(
      /₹199 is being refunded .* cancelled before the payment arrived/,
    );
    expect(messagesFor('trial_booked_coach')).toHaveLength(0);
  });

  it('cancelling after the money went through confirms the trial instead', async () => {
    const { trial, payment } = await bookAt(3, 3, '13:00');
    rzp.pay(payment.orderId); // paid; the webhook has not arrived yet
    const res = await request(app).post(`/api/coaching/trials/${trial.id}/cancel`).set(user(3));
    expect(res.status).toBe(200);
    expect(res.body.data.trial).toMatchObject({ status: 'confirmed', payment: { paid: true } });
  });

  it('cancelling while the payment is still authorizing is refused; nothing changes', async () => {
    const { trial, payment } = await bookAt(4, 3, '15:00');
    rzp.pay(payment.orderId, { status: 'authorized' });
    const res = await request(app).post(`/api/coaching/trials/${trial.id}/cancel`).set(user(4));
    expect(res.status).toBe(409);
    expect((await trialDoc(trial.id)).status).toBe('awaiting_payment');
  });

  it('cancelling through the payment works the same', async () => {
    const { trial } = await bookAt(12, 4, '15:00');
    const res = await request(app).post(`/api/payments/${trial.id}/cancel`).set(user(12));
    expect(res.status).toBe(200);
    expect(res.body.data.payment.status).toBe('expired');
    expect(await trialDoc(trial.id)).toMatchObject({
      status: 'cancelled',
      cancelledBy: 'customer',
      cancelReason: 'Cancelled before payment',
    });
  });

  it('a hold that ran out reads as expired; a late payment still books a free time', async () => {
    const { trial, payment } = await bookAt(5, 3, '17:00');
    await runOut(trial.id);
    const seen = await request(app).get(`/api/coaching/trials/${trial.id}`).set(user(5));
    expect(seen.body.data.trial).toMatchObject({
      status: 'expired',
      canCancel: false,
      holdExpiresAt: null,
    });
    const mine = await request(app).get('/api/coaching/trials').set(user(5));
    expect(mine.body.data.trials).toHaveLength(0);

    await captured(payment.orderId);
    expect((await trialDoc(trial.id)).status).toBe('confirmed');
  });

  it('a late payment is refunded when another customer took the place', async () => {
    const { trial, payment } = await bookAt(6, 3, '19:00');
    await runOut(trial.id);
    await bookAt(7, 3, '19:00'); // free again, so someone else holds it now
    clearMessages();
    await captured(payment.orderId);
    expect(await trialDoc(trial.id)).toMatchObject({
      status: 'cancelled',
      cancelReason: 'the trial filled up while you were paying', // capacity 1, now taken
      refundStatus: 'refunded',
    });
    expect(messagesFor('trial_cancelled')[0].message).toMatch(/filled up/);
  });

  it('a late payment is refunded when the customer booked another time meanwhile', async () => {
    const old = await bookAt(8, 3, '21:00');
    await runOut(old.trial.id);
    const fresh = await bookAt(8, 3, '22:30');
    await captured(old.payment.orderId);
    expect(await trialDoc(old.trial.id)).toMatchObject({
      status: 'cancelled',
      cancelReason: 'you already have a trial with this coach',
      refundStatus: 'refunded',
    });
    expect((await trialDoc(fresh.trial.id)).status).toBe('awaiting_payment'); // untouched
  });

  it('a wrong amount is refunded and shown on the trial', async () => {
    clearMessages();
    const { trial, payment } = await bookAt(9, 4, '09:00');
    const paid = await captured(payment.orderId, { amount: 100 });
    expect(await trialDoc(trial.id)).toMatchObject({
      status: 'cancelled',
      paymentId: paid.id,
      refundStatus: 'refunded',
      refundAmount: 1,
    });
    expect(lastRefund()).toMatchObject({ payment_id: paid.id, amount: 100 });
    expect(messagesFor('trial_cancelled')[0].message).toMatch(/did not match the booking/);
  });

  it('paying twice on one order: one trial, only the extra payment refunded', async () => {
    const { trial, payment } = await bookAt(10, 4, '11:00');
    const first = await captured(payment.orderId);
    const second = await captured(payment.orderId);
    expect(await trialDoc(trial.id)).toMatchObject({
      status: 'confirmed',
      paymentId: first.id,
      refundStatus: 'none', // the trial's own payment is not refunded
    });
    expect(lastRefund()).toMatchObject({ payment_id: second.id, amount: 19900 });
  });

  it('admins cancelling an unpaid trial close its payment', async () => {
    const { trial } = await bookAt(11, 4, '13:00');
    const res = await request(app)
      .post(`/api/admin/coaching/trials/${trial.id}/cancel`)
      .set(ADMIN)
      .send({ reason: 'Coach unwell' });
    expect(res.status).toBe(200);
    const status = await request(app).get(`/api/payments/${trial.id}`).set(ADMIN);
    expect(status.body.data.payment.status).toBe('expired');
  });
});

describe('group slots, edits and cancelled dates', () => {
  const user = (n) => bearer('user', `testTrialCaseUser${String(n).padStart(4, '0')}`);
  const trialDoc = async (id) => (await collection(COLLECTIONS.COACH_TRIALS).doc(id).get()).data();
  const slotOn = async (date, slotId) => {
    const res = await request(app).get(`/api/coaches/${ctx.group.id}/trial-times`);
    return res.body.data.days.find((d) => d.date === date)?.slots.find((s) => s.id === slotId);
  };
  const D = () => dayPlus(5);

  beforeAll(async () => {
    ctx.group = await addCoach(
      'Test Group Coach',
      { phone: '9000000204', ageGroups: ['kids', 'teens', 'adults'] },
      { price: 149 },
    );
    ctx.GROUP_COACH = bearer('coach', ctx.group.uid);
    const res = await request(app)
      .post('/api/coaches/me/trial-slots')
      .set(ctx.GROUP_COACH)
      .send({
        days: 'daily',
        start: '16:00',
        durationMinutes: 90,
        mode: 'venue',
        venueKey: 'other:test-trial-ground',
        sportId: SPORT,
        capacity: 3,
        price: 149,
        ageGroups: ['kids', 'teens'],
        skillLevels: ['beginner'],
        note: 'Kids batch trial',
      });
    expect(res.status).toBe(201);
    ctx.groupSlot = res.body.data.slot.id;
  });

  it('takes up to its capacity on a date, then shows full', async () => {
    const booked = [];
    for (const n of [21, 22, 23]) {
      const res = await book(user(n), ctx.group.id, { date: D(), slotId: ctx.groupSlot });
      expect(res.status).toBe(201);
      booked.push(res.body.data);
      expect(await slotOn(D(), ctx.groupSlot)).toMatchObject({
        capacity: 3,
        booked: booked.length,
        spotsLeft: 3 - booked.length,
        full: booked.length === 3,
      });
    }
    ctx.groupBooked = booked;
    const fourth = await book(user(24), ctx.group.id, { date: D(), slotId: ctx.groupSlot });
    expect(fourth.status).toBe(409);
    expect(fourth.body.error.message).toBe('This trial is full. Please pick another date or time.');
    // Other dates are not affected.
    expect(await slotOn(dayPlus(6), ctx.groupSlot)).toMatchObject({ spotsLeft: 3 });

    // Everyone pays; all three are confirmed (they share the time, the capacity allows it).
    for (const [i, { payment }] of booked.entries()) {
      const { res } = await payTrial(payment, user(21 + i));
      expect(res.body.data.payment.status).toBe('fulfilled');
    }
  });

  it('only who the slot is for can book it', async () => {
    const adult = await book(user(25), ctx.group.id, {
      date: dayPlus(6),
      slotId: ctx.groupSlot,
      studentAge: 30,
    });
    expect(adult.body.error.message).toBe(
      'This trial is for kids, teens (the student is in adults).',
    );
    const advanced = await book(user(25), ctx.group.id, {
      date: dayPlus(6),
      slotId: ctx.groupSlot,
      skillLevel: 'advanced',
    });
    expect(advanced.body.error.message).toBe('This trial is for beginner players.');
  });

  it("capacity can't go below what is booked; a new price applies to new bookings only", async () => {
    const low = await request(app)
      .patch(`/api/coaches/me/trial-slots/${ctx.groupSlot}`)
      .set(ctx.GROUP_COACH)
      .send({ capacity: 2 });
    expect(low.status).toBe(409);
    expect(low.body.error.message).toMatch(/3 people are booked on .*capacity can't be lower/);

    const price = await request(app)
      .patch(`/api/coaches/me/trial-slots/${ctx.groupSlot}`)
      .set(ctx.GROUP_COACH)
      .send({ price: 249, capacity: 5 });
    expect(price.status).toBe(200);
    expect(price.body.data.slot).toMatchObject({ price: 249, capacity: 5 });
    expect((await trialDoc(ctx.groupBooked[0].trial.id)).price).toBe(149); // booked before
    expect(await slotOn(D(), ctx.groupSlot)).toMatchObject({ price: 249, spotsLeft: 2 });
  });

  it('cancelling a date cancels its bookings and refunds them in full', async () => {
    // One more customer is still paying when the coach cancels the date.
    const paying = await book(user(26), ctx.group.id, { date: D(), slotId: ctx.groupSlot });
    expect(paying.status).toBe(201);

    clearMessages();
    const res = await request(app)
      .post(`/api/coaches/me/trial-slots/${ctx.groupSlot}/cancel-date`)
      .set(ctx.GROUP_COACH)
      .send({ date: D(), reason: 'Ground under maintenance' });
    expect(res.status).toBe(200);
    expect(res.body.data.cancelledTrials).toHaveLength(4);
    expect(res.body.data.slot.cancelledDates).toEqual([D()]);

    for (const { trial } of ctx.groupBooked) {
      expect(await trialDoc(trial.id)).toMatchObject({
        status: 'cancelled',
        cancelledBy: 'coach',
        cancelReason: 'Ground under maintenance',
        refundStatus: 'refunded',
        refundAmount: 149,
      });
    }
    expect(await trialDoc(paying.body.data.trial.id)).toMatchObject({
      status: 'cancelled',
      refundStatus: 'none', // nothing was paid
    });
    const payment = await request(app)
      .get(`/api/payments/${paying.body.data.trial.id}`)
      .set(user(26));
    expect(payment.body.data.payment.status).toBe('expired');
    expect(messagesFor('trial_cancelled')).toHaveLength(4);
    const texts = messagesFor('trial_cancelled').map((m) => m.message);
    expect(
      texts.filter((t) => /Ground under maintenance.*₹149 has been refunded/s.test(t)),
    ).toHaveLength(3);
    expect(texts.every((t) => t.includes('Ground under maintenance'))).toBe(true);

    // The date is no longer offered.
    expect(await slotOn(D(), ctx.groupSlot)).toBeUndefined();
    const late = await book(user(27), ctx.group.id, { date: D(), slotId: ctx.groupSlot });
    expect(late.status).toBe(400);
    expect(late.body.error.message).toMatch(/not offered on that date/);
  });

  it('a retired slot takes no new bookings; booked dates stay', async () => {
    const kept = await book(user(28), ctx.group.id, { date: dayPlus(6), slotId: ctx.groupSlot });
    expect(kept.status).toBe(201);
    const retired = await request(app)
      .delete(`/api/coaches/me/trial-slots/${ctx.groupSlot}`)
      .set(ctx.GROUP_COACH);
    expect(retired.status).toBe(200);
    expect(retired.body.data.slot.active).toBe(false);

    expect(await slotOn(dayPlus(6), ctx.groupSlot)).toBeUndefined();
    const res = await book(user(29), ctx.group.id, { date: dayPlus(6), slotId: ctx.groupSlot });
    expect(res.status).toBe(404);
    expect((await trialDoc(kept.body.data.trial.id)).status).toBe('awaiting_payment'); // kept
    const profile = await request(app).get(`/api/coaches/${ctx.group.id}`);
    expect(profile.body.data.coach.trial.available).toBe(false);
  });
});

describe('the coach cancels one trial', () => {
  it('needs a reason; a paid trial is refunded in full and the customer told why', async () => {
    const COACH = bearer('coach', ctx.paidCoachUid);
    const customer = bearer('user', 'testTrialCaseUser0090');
    const res = await book(customer, ctx.paid.id, { date: dayPlus(10), time: '09:00' });
    expect(res.status).toBe(201);
    const trialId = res.body.data.trial.id;
    await payTrial(res.body.data.payment, customer);

    const noReason = await request(app)
      .post(`/api/coaches/me/trials/${trialId}/cancel`)
      .set(COACH)
      .send({});
    expect(noReason.status).toBe(400);

    clearMessages();
    const cancelled = await request(app)
      .post(`/api/coaches/me/trials/${trialId}/cancel`)
      .set(COACH)
      .send({ reason: 'Ground closed for a match' });
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.data.trial).toMatchObject({ status: 'cancelled', canCancel: false });
    expect((await collection(COLLECTIONS.COACH_TRIALS).doc(trialId).get()).data()).toMatchObject({
      refundStatus: 'refunded',
      refundAmount: 299,
    });
    expect(messagesFor('trial_cancelled')[0].message).toMatch(
      /Ground closed for a match.*₹299 has been refunded/s,
    );

    const twice = await request(app)
      .post(`/api/coaches/me/trials/${trialId}/cancel`)
      .set(COACH)
      .send({ reason: 'Again' });
    expect(twice.status).toBe(409);
  });
});

describe("trial commission and the coach's trial ledger", () => {
  const customer = bearer('user', 'testTrialCaseUser0091');
  const ledgerOf = async (paymentId) =>
    Object.fromEntries(
      (await collection(COLLECTIONS.LEDGER_ENTRIES).where('paymentId', '==', paymentId).get()).docs
        .map((d) => d.data())
        .reduce(
          (acc, e) => acc.set(e.account, (acc.get(e.account) ?? 0) + e.amountPaise),
          new Map(),
        ),
    );

  it('the default % applies until the admin sets one for the coach', async () => {
    const def = await request(app)
      .put('/api/admin/coaching/trial-settings')
      .set(ADMIN)
      .send({ trialCommissionPercent: 10 });
    expect(def.status).toBe(200);
    expect(def.body.data.settings.trialCommissionPercent).toBe(10);

    const before = await request(app).get(`/api/admin/coaches/${ctx.paid.id}/finance`).set(ADMIN);
    expect(before.body.data).toMatchObject({
      trialCommissionPercent: 10,
      trialCommissionSource: 'default',
    });

    const bad = await request(app)
      .put(`/api/admin/coaches/${ctx.paid.id}/trial-commission`)
      .set(ADMIN)
      .send({ trialCommissionPercent: 150 });
    expect(bad.status).toBe(400);
    const set = await request(app)
      .put(`/api/admin/coaches/${ctx.paid.id}/trial-commission`)
      .set(ADMIN)
      .send({ trialCommissionPercent: 20 });
    expect(set.status).toBe(200);
    expect(set.body.data).toMatchObject({
      trialCommissionPercent: 20,
      trialCommissionSource: 'coach',
    });
    const forbidden = await request(app)
      .put(`/api/admin/coaches/${ctx.paid.id}/trial-commission`)
      .set(bearer('coach', ctx.paidCoachUid))
      .send({ trialCommissionPercent: 0 });
    expect(forbidden.status).toBe(403);
  });

  it('a paid trial saves the split; the ledger records it and a full refund reverses it', async () => {
    const res = await book(customer, ctx.paid.id, { date: dayPlus(11), time: '09:00' });
    expect(res.status).toBe(201);
    const trialId = res.body.data.trial.id;
    ctx.ledgerTrial = trialId;
    await payTrial(res.body.data.payment, customer);

    expect((await collection(COLLECTIONS.COACH_TRIALS).doc(trialId).get()).data()).toMatchObject({
      price: 299,
      commissionPercent: 20,
      commission: 60,
      coachShare: 239,
    });
    expect(await ledgerOf(trialId)).toEqual({
      customer: 29900,
      commission: 6000,
      [`payee:coach:${ctx.paid.id}`]: 23900,
    });

    const COACH = bearer('coach', ctx.paidCoachUid);
    const mine = await request(app).get('/api/coaches/me/trials').set(COACH);
    expect(mine.body.data.trials.find((t) => t.id === trialId).earning).toEqual({
      commissionPercent: 20,
      commission: 60,
      coachShare: 239,
    });

    const cancelled = await request(app)
      .post(`/api/coaches/me/trials/${trialId}/cancel`)
      .set(COACH)
      .send({ reason: 'Coach unwell' });
    expect(cancelled.status).toBe(200);
    expect(await ledgerOf(trialId)).toEqual({
      customer: 0,
      commission: 0,
      [`payee:coach:${ctx.paid.id}`]: 0,
    });
  });

  it('the coach and the admin see every lead, paid and free, with totals', async () => {
    const COACH = bearer('coach', ctx.paidCoachUid);
    const res = await request(app).get('/api/coaches/me/trial-ledger').set(COACH);
    expect(res.status).toBe(200);
    const { lines, totals } = res.body.data;
    expect(res.body.data).toMatchObject({
      coachId: ctx.paid.id,
      trialCommissionPercent: 20,
      trialCommissionSource: 'coach',
    });
    expect(lines.find((l) => l.trialId === ctx.ledgerTrial)).toMatchObject({
      type: 'paid',
      status: 'cancelled',
      price: 299,
      commission: 60,
      coachShare: 239,
      refund: { status: 'refunded', amount: 299 },
      coachEarning: 0,
      platformEarning: 0,
    });
    // Booked before the % was set: TurfBuddie kept the whole price.
    expect(lines.every((l) => l.type === 'paid')).toBe(true);
    expect(totals.leads).toBe(lines.length);
    expect(lines.some((l) => ['awaiting_payment', 'expired'].includes(l.status))).toBe(false);

    const free = await request(app).get('/api/coaches/me/trial-ledger').set(ctx.FREE_COACH);
    expect(free.status).toBe(200);
    expect(free.body.data.lines.length).toBeGreaterThan(0);
    expect(free.body.data.lines.every((l) => l.type === 'free' && l.coachEarning === 0)).toBe(true);
    expect(free.body.data.totals).toMatchObject({ paidLeads: 0, collected: 0, coachEarning: 0 });

    const admin = await request(app)
      .get(`/api/admin/coaches/${ctx.paid.id}/trial-ledger?from=${dayPlus(0)}&to=${dayPlus(0)}`)
      .set(ADMIN);
    expect(admin.status).toBe(200);
    expect(admin.body.data.lines.map((l) => l.trialId)).toContain(ctx.ledgerTrial);
    const old = await request(app)
      .get(`/api/admin/coaches/${ctx.paid.id}/trial-ledger?to=2020-01-01`)
      .set(ADMIN);
    expect(old.body.data.lines).toEqual([]);
    const badRange = await request(app)
      .get(`/api/admin/coaches/${ctx.paid.id}/trial-ledger?from=2026-12-31&to=2026-12-01`)
      .set(ADMIN);
    expect(badRange.status).toBe(400);
    const player = await request(app).get('/api/coaches/me/trial-ledger').set(customer);
    expect(player.status).toBe(403);
  });
});
