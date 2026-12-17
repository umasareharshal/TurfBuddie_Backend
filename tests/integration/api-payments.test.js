/**
 * Payments against DEV Firestore: tournament registration on the payments platform and the
 * Razorpay webhook URL (turf bookings are paid through the Orders API, tested in
 * tests/orders.test.js). The real RazorpayGateway runs against an in-memory Razorpay SDK
 * (tests/fixtures); signatures are real HMACs with a test secret. Firebase Auth is faked;
 * messages are captured. Everything created is deleted afterwards and the seeded fake dataset
 * is reset.
 */
import { createHmac } from 'node:crypto';

import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { createFakeRazorpayClient } from '../fixtures/fake-razorpay-client.js';

const state = vi.hoisted(() => {
  process.env.RAZORPAY_KEY_ID = 'rzp_test_fake';
  process.env.RAZORPAY_KEY_SECRET = 'test-razorpay-key-secret';
  process.env.RAZORPAY_WEBHOOK_SECRET = 'test-razorpay-webhook-secret';
  const emails = [];
  const whatsapp = [];
  const fakeAuth = {
    async verifyIdToken(token) {
      const match = /^test:(admin|owner|user):([^:]+)(?::(.+))?$/.exec(token);
      if (!match) throw Object.assign(new Error('bad'), { code: 'auth/argument-error' });
      const [, role, uid, email] = match;
      return { uid, ...(email && { email }), ...(role === 'admin' && { admin: true }) };
    },
  };
  return { emails, whatsapp, fakeAuth };
});

vi.mock('#src/infrastructure/firebase.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getAdminAuth: () => state.fakeAuth,
}));
vi.mock('#src/infrastructure/mailer.js', () => ({
  sendEmail: async (mail) => {
    state.emails.push(mail);
  },
}));
vi.mock('#src/modules/whatsapp/whatsapp-sender.js', async (importOriginal) => ({
  ...(await importOriginal()),
  sendWhatsAppText: async (phone, message, { event } = {}) => {
    state.whatsapp.push({ phone, message, event });
    return { ok: true };
  },
}));

const { createApp } = await import('#src/app.js');
const { COLLECTIONS, SUBCOLLECTIONS, collection } =
  await import('#src/infrastructure/collections.js');
const { RazorpayGateway } = await import('#src/modules/payments/gateways/razorpay.gateway.js');
const { registerGateway, resetGateways } = await import('#src/modules/payments/gateways/index.js');
const { paymentService } = await import('#src/modules/payments/payment.service.js');
const { FAKE, seedDataset } = await import('../fixtures/firestore-fixtures.js');

const rzp = createFakeRazorpayClient();
const app = createApp();
const USER = { Authorization: `Bearer test:user:${FAKE.USER_UID}` };
const FRIEND_EMAIL = 'test.friend@example.com';
const FRIEND = { Authorization: `Bearer test:user:${FAKE.LEGACY_USER_UID}:${FRIEND_EMAIL}` };
const RACER = { Authorization: 'Bearer test:user:testRacerUid000000000001' };

const createdPayments = new Set();
const eventIds = new Set();

const doc = (name, id) => collection(name).doc(id);
let eventCounter = 0;
const webhook = (event, secret = process.env.RAZORPAY_WEBHOOK_SECRET) => {
  const body = JSON.stringify(event);
  const eventId = `evt_TESTPAY${Date.now()}_${(eventCounter += 1)}`;
  eventIds.add(eventId);
  return request(app)
    .post('/api/payment/webhook')
    .set('content-type', 'application/json')
    .set('x-razorpay-signature', createHmac('sha256', secret).update(body).digest('hex'))
    .set('x-razorpay-event-id', eventId)
    .send(body);
};
const captured = (entity) => ({ event: 'payment.captured', payload: { payment: { entity } } });

beforeAll(async () => {
  registerGateway(
    'razorpay',
    new RazorpayGateway({
      keyId: 'rzp_test_fake',
      keySecret: process.env.RAZORPAY_KEY_SECRET,
      webhookSecret: process.env.RAZORPAY_WEBHOOK_SECRET,
      client: rzp,
    }),
  );
  await seedDataset();
});

beforeEach(() => {
  rzp.reset();
  state.emails.length = 0;
  state.whatsapp.length = 0;
});

afterAll(async () => {
  resetGateways();
  for (const id of createdPayments) {
    await doc(COLLECTIONS.PAYMENTS, id).delete();
    await doc(COLLECTIONS.PENDING_REGISTRATIONS, id).delete();
    const ledger = await collection(COLLECTIONS.LEDGER_ENTRIES).where('paymentId', '==', id).get();
    await Promise.all(ledger.docs.map((d) => d.ref.delete()));
  }
  for (const id of eventIds) await doc(COLLECTIONS.PAYMENT_EVENTS, `razorpay_${id}`).delete();
  const teams = await doc(COLLECTIONS.TOURNAMENTS, FAKE.TOURNAMENT_ID)
    .collection(SUBCOLLECTIONS.TOURNAMENT_TEAMS)
    .get();
  const newTeams = teams.docs.filter((d) => d.id !== 'testTeam0000000000000001');
  await Promise.all(newTeams.map((d) => d.ref.delete()));
  await seedDataset();
});

describe('payment webhook', () => {
  it('rejects a bad signature and ignores other events', async () => {
    expect((await webhook(captured('order_x', 'pay_x'), 'wrong-secret')).status).toBe(400);
    expect((await webhook({ event: 'payment.failed', payload: {} })).status).toBe(200);
  });
});

describe('tournament registration', () => {
  const team = {
    teamName: 'Test Payers',
    captainName: 'Test Captain',
    captainPhone: '+910000000001',
    players: [{ name: 'Test Player 1' }, 'Test Player 2'],
  };
  const register = async (auth = USER) => {
    const res = await request(app)
      .post(`/api/tournaments/${FAKE.TOURNAMENT_ID}/register-team`)
      .set(auth)
      .send(team);
    if (res.body.paymentId) createdPayments.add(res.body.paymentId);
    return res;
  };
  /**
   * The customer pays the registration's order, Razorpay sends payment.captured, then the app
   * reads GET /api/payments/:id (as the registering user).
   */
  const payAndRead = async (registration, auth, paid = rzp.pay(registration.orderId)) => {
    expect((await webhook(captured(paid))).status).toBe(200);
    return request(app).get(`/api/payments/${registration.paymentId}`).set(auth);
  };
  const tournamentRef = () => doc(COLLECTIONS.TOURNAMENTS, FAKE.TOURNAMENT_ID);
  const registrationDoc = async (id) =>
    (await doc(COLLECTIONS.PENDING_REGISTRATIONS, id).get()).data();

  it('requires login to register a team', async () => {
    const res = await request(app)
      .post(`/api/tournaments/${FAKE.TOURNAMENT_ID}/register-team`)
      .send(team);
    expect(res.status).toBe(401);
  });

  it('refuses closed tournaments', async () => {
    const res = await register(); // the seeded tournament is "completed"
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/closed/);
  });

  it('registers the team once after payment (webhook, repeat, status read)', async () => {
    await tournamentRef().update({ status: 'upcoming', registeredTeams: 1, maxTeams: 8 });
    const res = await register();
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      registrationId: res.body.paymentId,
      amount: 210000,
      currency: 'INR',
      keyId: 'rzp_test_fake',
      orderId: expect.stringMatching(/^order_/),
      payment: { checkout: { orderId: res.body.orderId } },
    });
    expect(await registrationDoc(res.body.registrationId)).toMatchObject({
      status: 'pending',
      userUid: FAKE.USER_UID,
      orderId: res.body.orderId,
    });
    // The seat is held while paying.
    const held = (await tournamentRef().get()).data();
    expect(held.holds[res.body.registrationId]).toMatchObject({ userUid: FAKE.USER_UID });
    const during = await request(app).get(`/api/tournaments/${FAKE.TOURNAMENT_ID}`);
    expect(during.body.tournament).toMatchObject({
      registeredTeams: 1,
      heldTeams: 1,
      slotsLeft: 6,
    });

    const paid = rzp.pay(res.body.orderId);
    const ok = await payAndRead(res.body, USER, paid);
    expect(ok.status).toBe(200);
    expect(ok.body.data).toMatchObject({
      payment: { status: 'fulfilled', purpose: 'tournament_registration' },
      result: { registrationId: res.body.registrationId, teamId: res.body.registrationId },
    });
    expect((await tournamentRef().get()).data().registeredTeams).toBe(2);
    const details = await request(app).get(`/api/tournaments/${FAKE.TOURNAMENT_ID}`);
    expect(details.body.tournament).toMatchObject({
      registeredTeams: 2,
      heldTeams: 0,
      slotsLeft: 6,
    });
    expect(details.body.tournament.holds).toBeUndefined();
    const stored = await tournamentRef()
      .collection(SUBCOLLECTIONS.TOURNAMENT_TEAMS)
      .doc(res.body.registrationId)
      .get();
    expect(stored.data()).toMatchObject({ registeredBy: FAKE.USER_UID, paymentId: paid.id });
    expect(await registrationDoc(res.body.registrationId)).toMatchObject({
      status: 'registered',
      teamId: res.body.registrationId,
      paymentId: paid.id,
    });
    expect(state.whatsapp.map((m) => m.phone)).toContain('+910000000001');

    // Kept as the player's registration record.
    const mine = await request(app).get('/api/tournaments/my-registrations').set(USER);
    expect(mine.body.registrations.map((r) => r.registrationId)).toEqual(
      expect.arrayContaining([res.body.registrationId, 'order_TEST0000000004']),
    );

    // A repeated webhook and status reads change nothing.
    const again = await payAndRead(res.body, USER, paid);
    expect(again.body.data.result.teamId).toBe(res.body.registrationId);
    expect((await tournamentRef().get()).data().registeredTeams).toBe(2);

    // One team per user: a second registration is refused before any payment.
    const duplicate = await register();
    expect(duplicate.status).toBe(409);
    expect(duplicate.body).toEqual({
      error: 'You have already registered a team for this tournament',
    });
  });

  it('refunds a second payment by the same user (two registrations opened before paying)', async () => {
    await tournamentRef().update({ status: 'upcoming', maxTeams: 8 });
    const first = (await register(RACER)).body;
    // A double tap resumes the same registration (one seat, one order).
    const tapped = (await register(RACER)).body;
    expect(tapped).toMatchObject({ registrationId: first.registrationId, orderId: first.orderId });
    // The first hold runs out (as if 30 minutes passed); a new registration gets a new seat.
    await tournamentRef().update({
      [`holds.${first.registrationId}.expiresAt`]: new Date(Date.now() - 1000).toISOString(),
    });
    const second = (await register(RACER)).body;
    expect(first.paymentId).toBeTruthy();
    expect(second.paymentId).toBeTruthy();
    expect(second.registrationId).not.toBe(first.registrationId);
    const holds = (await tournamentRef().get()).data().holds;
    expect(Object.keys(holds)).toEqual([second.registrationId]); // the expired one was pruned

    expect((await payAndRead(first, RACER)).body.data.payment.status).toBe('fulfilled');
    const res = await payAndRead(second, RACER);
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      payment: { status: 'refunded', rejectReason: 'Already registered' },
      result: null,
    });
    expect(rzp.calls.refund).toBe(1);
    expect(await registrationDoc(second.registrationId)).toMatchObject({
      status: 'refunded',
      refundReason: 'Already registered',
      refundStatus: 'processed',
    });
    // The webhook again gives the same answer, and refunds nothing more.
    expect(
      (await payAndRead(second, RACER, [...rzp.payments_.values()].at(-1))).body.data.payment,
    ).toMatchObject({ status: 'refunded' });
    expect(rzp.calls.refund).toBe(1);
  });

  it('refunds the fee when the tournament filled up before payment', async () => {
    await tournamentRef().update({ status: 'upcoming', registeredTeams: 7, maxTeams: 8 });
    const registration = (await register(FRIEND)).body;
    await tournamentRef().update({ registeredTeams: 8 });
    const res = await payAndRead(registration, FRIEND);
    expect(res.body.data.payment).toMatchObject({
      status: 'refunded',
      rejectReason: 'Tournament full',
    });
    expect(rzp.calls.refund).toBe(1);
    expect((await registrationDoc(registration.registrationId)).status).toBe('refunded');
    expect((await tournamentRef().get()).data().registeredTeams).toBe(8);
  });

  it('Checkout closed without paying: cancel frees the seat at once', async () => {
    await tournamentRef().update({ status: 'upcoming', registeredTeams: 1, maxTeams: 8 });
    const registration = (await register(FRIEND)).body;
    expect((await tournamentRef().get()).data().holds[registration.registrationId]).toBeTruthy();
    const res = await request(app)
      .post(`/api/payments/${registration.paymentId}/cancel`)
      .set(FRIEND);
    expect(res.status).toBe(200);
    expect(res.body.data.payment).toMatchObject({
      status: 'expired',
      cancelledAt: expect.any(String),
    });
    expect(
      (await tournamentRef().get()).data().holds?.[registration.registrationId],
    ).toBeUndefined();
    expect(await registrationDoc(registration.registrationId)).toMatchObject({
      status: 'expired',
      cancelledAt: expect.any(String),
    });
  });

  it('an unpaid registration expires with its payment', async () => {
    await tournamentRef().update({ status: 'upcoming', registeredTeams: 1, maxTeams: 8 });
    const registration = (await register(FRIEND)).body;
    expect(await paymentService.expire(registration.paymentId)).toBe(true);
    expect((await registrationDoc(registration.registrationId)).status).toBe('expired');
    const mine = await request(app).get('/api/tournaments/my-registrations').set(FRIEND);
    expect(
      mine.body.registrations.find((r) => r.registrationId === registration.registrationId),
    ).toMatchObject({ status: 'expired', paymentStatus: 'expired' });
  });
});
