/**
 * Tournaments, offline: admin create with `org`, logged-in team registration paid through the
 * payments platform (completed by the signed Razorpay webhook; the app only polls
 * GET /api/payments/:id), every post-payment case of the webhook, "My registrations" list /
 * detail, and the unchanged public listing and teams routes. Repositories are in memory; the
 * real RazorpayGateway runs against an in-memory Razorpay SDK.
 */
import { createHmac } from 'node:crypto';

import request from 'supertest';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { createFakeRazorpayClient } from './fixtures/fake-razorpay-client.js';

const state = vi.hoisted(() => {
  process.env.RAZORPAY_KEY_SECRET = 'unit-key-secret';
  const db = {
    tournaments: new Map(), // id -> stored tournament
    teams: new Map(), // tournamentId -> Map(teamId -> team)
    registrations: new Map(), // orderId -> registration
  };
  const fakeAuth = {
    async verifyIdToken(token) {
      const match = /^test:(admin|user):(.+)$/.exec(token);
      if (!match) throw Object.assign(new Error('bad'), { code: 'auth/argument-error' });
      return { uid: match[2], ...(match[1] === 'admin' && { admin: true }) };
    },
  };
  return { db, fakeAuth, seq: { tournament: 0, team: 0 }, notified: [], notifiedData: [] };
});

vi.mock('#src/infrastructure/firebase.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getAdminAuth: () => state.fakeAuth,
  getDb: () => ({ runTransaction: (work) => work({}) }),
}));

vi.mock('#src/modules/payments/payment-events.repository.js', async () =>
  (await import('./fixtures/payment-platform-memory.js')).paymentEventsModule(),
);
vi.mock('#src/modules/payments/payments.repository.js', async () =>
  (await import('./fixtures/payment-platform-memory.js')).paymentsModule(),
);
vi.mock('#src/modules/payments/ledger.repository.js', async (importOriginal) =>
  (await import('./fixtures/payment-platform-memory.js')).ledgerModule(await importOriginal()),
);

vi.mock('#src/modules/notifications/booking-notifications.js', () => ({
  bookingNotifications: {
    tournamentRegistered: async (data) => {
      state.notifiedData.push(data);
      state.notified.push(['registered', data.teamName]);
    },
    refunded: async (data) => state.notified.push(['refunded', data.reason]),
  },
}));

vi.mock('#src/modules/turfs/turfs.repository.js', () => ({
  turfsRepository: {
    findById: async (id) =>
      id === 'turfArena1' ? { id, ownerId: 'ownerUidArena1', raw: { name: 'Arena' } } : null,
  },
}));

vi.mock('#src/modules/tournaments/tournaments.repository.js', async () => {
  const model = await import('#src/modules/tournaments/tournament.model.js');
  const { toEntity } = await import('#src/core/db/entity.js');
  const { validateWrite } = await import('#src/core/db/write-validation.js');
  const { db } = state;
  const tournament = (id) =>
    db.tournaments.has(id)
      ? toEntity(id, structuredClone(db.tournaments.get(id)), model.normalizeTournament)
      : null;
  const registration = (id) =>
    toEntity(id, structuredClone(db.registrations.get(id)), model.normalizePendingRegistration);
  return {
    tournamentsRepository: {
      list: async () => [...db.tournaments.keys()].map(tournament),
      findById: async (id) => tournament(id),
      create: async (data) => {
        const valid = validateWrite(model.tournamentWriteSchema, data, 'tournament');
        const id = `testTournament${++state.seq.tournament}`;
        db.tournaments.set(id, {
          ...valid,
          startDate: valid.startDate.toISOString(),
          endDate: valid.endDate.toISOString(),
          registeredTeams: 0,
          status: 'upcoming',
          createdAt: new Date().toISOString(),
        });
        return id;
      },
      setTurf: async (id, { turfId, ownerId }) => {
        Object.assign(db.tournaments.get(id), { turfId, ownerId: ownerId ?? null });
      },
      incrementRegisteredTeams: async (id, by) => {
        db.tournaments.get(id).registeredTeams += by;
      },
      holdSeat: async (id, registrationId, { userUid, expiresAt }, { prune = [] } = {}) => {
        const t = db.tournaments.get(id);
        t.holds = { ...t.holds, [registrationId]: { userUid, expiresAt: expiresAt.toISOString() } };
        for (const ref of prune) delete t.holds[ref];
      },
      releaseSeat: async (id, registrationId) => {
        const t = db.tournaments.get(id);
        if (!t) throw new Error('5 NOT_FOUND: no tournament');
        if (t.holds) delete t.holds[registrationId];
      },
      listTeams: async (tournamentId) =>
        [...(db.teams.get(tournamentId) ?? new Map())].map(([id, raw]) =>
          toEntity(id, structuredClone(raw), model.normalizeTeam),
        ),
      findTeamByUser: async (tournamentId, uid) => {
        const found = [...(db.teams.get(tournamentId) ?? new Map())].find(
          ([, raw]) => raw.registeredBy === uid,
        );
        return found ? toEntity(found[0], structuredClone(found[1]), model.normalizeTeam) : null;
      },
      addTeam: async (tournamentId, data, { id } = {}) => {
        const valid = validateWrite(model.teamWriteSchema, { ...data, tournamentId }, 'team');
        const teamId = id ?? `testTeam${++state.seq.team}`;
        if (!db.teams.has(tournamentId)) db.teams.set(tournamentId, new Map());
        db.teams
          .get(tournamentId)
          .set(teamId, { ...valid, registeredAt: new Date().toISOString() });
        return teamId;
      },
    },
    pendingRegistrationsRepository: {
      findById: async (id) => (db.registrations.has(id) ? registration(id) : null),
      listByUser: async (uid) =>
        [...db.registrations.keys()]
          .map(registration)
          .filter((r) => r.userUid === uid)
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime()),
      create: async (id, data) => {
        const valid = validateWrite(
          model.pendingRegistrationWriteSchema,
          data,
          'pending registration',
        );
        // Strictly increasing createdAt, so "newest first" is deterministic.
        const createdAt = new Date(Date.now() + db.registrations.size).toISOString();
        db.registrations.set(id, { ...valid, status: 'pending', createdAt });
        return id;
      },
      delete: async (id) => db.registrations.delete(id),
      update: async (id, patch) =>
        db.registrations.set(id, { ...db.registrations.get(id), ...patch }),
    },
  };
});

const { createApp } = await import('#src/app.js');
const { RazorpayGateway } = await import('#src/modules/payments/gateways/razorpay.gateway.js');
const { registerGateway } = await import('#src/modules/payments/gateways/index.js');
const { resetPaymentEvents } = await import('./fixtures/payment-platform-memory.js');
const { tournamentRegistrationService } =
  await import('#src/modules/tournaments/tournament-registration.service.js');
const { tournamentsRepository } =
  await import('#src/modules/tournaments/tournaments.repository.js');
const { paymentEventsRepository } =
  await import('#src/modules/payments/payment-events.repository.js');
const { reconcileService } = await import('#src/modules/payments/reconcile.service.js');
const app = createApp();
const rzp = createFakeRazorpayClient();

const UID = 'testUserUid0000000000001';
const OTHER = 'testUserUid0000000000002';
const USER = { Authorization: `Bearer test:user:${UID}` };
const OTHER_USER = { Authorization: `Bearer test:user:${OTHER}` };
const ADMIN = { Authorization: 'Bearer test:admin:testAdminUid000000000001' };
const hmac = (secret, body) => createHmac('sha256', secret).update(body).digest('hex');

const ORG = {
  name: 'TurfBuddie Sports Org',
  type: 'sports_club',
  registrationNumber: 'ORG-2026-001',
  contactEmail: 'ops@turfbuddie.com',
  ytd: {
    fiscalYear: '2026',
    tournamentsHostedYtd: 4,
    teamsRegisteredYtd: 32,
    grossRevenueYtd: 48000,
  },
};
const NEW_TOURNAMENT = {
  name: 'Test Cup',
  description: 'A test tournament',
  image: 'https://example.com/cup.jpg',
  sport: 'football',
  venue: 'Test Arena',
  rules: 'No sliding tackles',
  teamSize: 7,
  maxTeams: 2,
  registrationFee: 500,
  prizePool: 10000,
  startDate: '2027-01-10',
  endDate: '2027-01-12',
};
const TEAM = {
  teamName: 'Test Strikers',
  captainName: 'Test Captain',
  captainPhone: '9000000001',
  players: [{ name: 'Test Player', phone: '9000000002' }, 'Test Player 2'],
};

const createTournament = (body = { ...NEW_TOURNAMENT, org: ORG }) =>
  request(app).post('/api/tournaments').set(ADMIN).send(body);
const register = (tournamentId, auth = USER, body = TEAM) =>
  request(app).post(`/api/tournaments/${tournamentId}/register-team`).set(auth).send(body);
let eventSeq = 0;
/** A webhook signed like Razorpay does (secret: unit-webhook-secret). */
const webhook = (event, payload, { eventId = `evt_${++eventSeq}`, secret } = {}) => {
  const body = JSON.stringify({ event, payload });
  return request(app)
    .post('/api/payments/webhooks/razorpay')
    .set('Content-Type', 'application/json')
    .set('x-razorpay-signature', hmac(secret ?? 'unit-webhook-secret', body))
    .set('x-razorpay-event-id', eventId)
    .send(body);
};
const paymentEvent = (event, entity, options) => webhook(event, { payment: { entity } }, options);
/** What the app does after checkout: GET /api/payments/:id (the payer's login). */
const status = (registration, auth = USER) =>
  request(app).get(`/api/payments/${registration.paymentId}`).set(auth);
/**
 * The customer pays (fake Razorpay), Razorpay sends payment.captured, then the app reads the
 * status. @returns the status response, plus the gateway payment and the webhook response.
 */
const pay = async (registration, auth = USER, options = {}) => {
  const paid = rzp.pay(registration.orderId, options);
  const hook = await paymentEvent('payment.captured', paid);
  const res = await status(registration, auth);
  return Object.assign(res, { gatewayPaymentId: paid.id, paid, hook });
};

beforeAll(() => {
  registerGateway(
    'razorpay',
    new RazorpayGateway({
      keyId: 'rzp_test_unit',
      keySecret: 'unit-key-secret',
      webhookSecret: 'unit-webhook-secret',
      client: rzp,
    }),
  );
});

beforeEach(() => {
  state.db.tournaments.clear();
  state.db.teams.clear();
  state.db.registrations.clear();
  rzp.reset();
  resetPaymentEvents();
  state.notified.length = 0;
  state.notifiedData.length = 0;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('POST /api/tournaments with org (admin)', () => {
  it('stores the org and its YTD figures and returns them in the listing', async () => {
    const res = await createTournament();
    expect(res.status).toBe(201);
    expect(state.db.tournaments.get(res.body.tournamentId).org).toEqual(ORG);

    const list = await request(app).get('/api/tournaments');
    expect(list.status).toBe(200);
    expect(list.body.tournaments[0]).toMatchObject({ id: res.body.tournamentId, org: ORG });
  });

  it('org is optional; bad org values are rejected', async () => {
    expect((await createTournament(NEW_TOURNAMENT)).status).toBe(201);
    for (const org of [
      { ...ORG, name: '' },
      { ...ORG, contactEmail: 'not-an-email' },
      { ...ORG, ytd: { ...ORG.ytd, grossRevenueYtd: -1 } },
      { ...ORG, ytd: { ...ORG.ytd, teamsRegisteredYtd: 'many' } },
      { ...ORG, ytd: { ...ORG.ytd, fiscalYear: 2026 } },
    ]) {
      const res = await createTournament({ ...NEW_TOURNAMENT, org });
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error: 'Invalid tournament data' });
    }
  });

  it('is still admin only', async () => {
    expect((await request(app).post('/api/tournaments').send(NEW_TOURNAMENT)).status).toBe(401);
    expect(
      (await request(app).post('/api/tournaments').set(USER).send(NEW_TOURNAMENT)).status,
    ).toBe(403);
  });
});

describe('tournament turf and its owner (admin)', () => {
  it('turfId on create stores the turf owner (never shown publicly); unknown turf → 400', async () => {
    const res = await createTournament({ ...NEW_TOURNAMENT, turfId: 'turfArena1' });
    expect(res.status).toBe(201);
    expect(state.db.tournaments.get(res.body.tournamentId)).toMatchObject({
      turfId: 'turfArena1',
      ownerId: 'ownerUidArena1',
    });
    const one = await request(app).get(`/api/tournaments/${res.body.tournamentId}`);
    expect(one.body.tournament.turfId).toBe('turfArena1');
    expect(one.body.tournament).not.toHaveProperty('ownerId');

    const bad = await createTournament({ ...NEW_TOURNAMENT, turfId: 'noSuchTurf' });
    expect(bad.status).toBe(400);
  });

  it('PATCH /:id/turf links an existing tournament (admin only); the owner is then notified', async () => {
    const { tournamentId } = (await createTournament()).body;
    const link = (headers, body = { turfId: 'turfArena1' }) =>
      request(app).patch(`/api/tournaments/${tournamentId}/turf`).set(headers).send(body);
    expect((await link(USER)).status).toBe(403);
    expect((await link(ADMIN, {})).status).toBe(400);
    const ok = await link(ADMIN);
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ tournamentId, turfId: 'turfArena1', ownerLinked: true });

    const res = await register(tournamentId, USER);
    await pay(res.body);
    expect(state.notifiedData.at(-1)).toMatchObject({
      teamName: TEAM.teamName,
      ownerId: 'ownerUidArena1',
      turfId: 'turfArena1',
      registeredTeams: 1,
    });
  });
});

describe('team registration and payment (logged in)', () => {
  it('registering needs a login', async () => {
    const { tournamentId } = (await createTournament()).body;
    expect((await register(tournamentId, {})).status).toBe(401);
    expect(rzp.calls.createOrder).toBe(0);
  });

  it('the owner is the token uid, never the body; the payment adds the team once', async () => {
    const { tournamentId } = (await createTournament()).body;
    const res = await register(tournamentId, USER, { ...TEAM, userUid: OTHER });
    expect(res.status).toBe(200);
    const { registrationId, paymentId, orderId } = res.body;
    expect(registrationId).toBe(paymentId);
    expect(res.body).toMatchObject({ amount: 50000, currency: 'INR', keyId: 'rzp_test_unit' });
    expect(state.db.registrations.get(registrationId)).toMatchObject({
      userUid: UID,
      status: 'pending',
      orderId,
    });
    expect(rzp.orders_.get(orderId).notes).toMatchObject({
      payment_id: paymentId,
      purpose: 'tournament_registration',
    });

    // Before paying, the app's status read shows the payment waiting.
    const waiting = await status(res.body);
    expect(waiting.status).toBe(200);
    expect(waiting.body.data).toMatchObject({ payment: { status: 'created' }, result: null });

    const ok = await pay(res.body);
    expect(ok.hook.status).toBe(200);
    expect(ok.hook.body.data).toEqual({ type: 'payment.captured', status: 'fulfilled' });
    expect(ok.status).toBe(200);
    expect(ok.body.data).toMatchObject({
      payment: { status: 'fulfilled' },
      result: { registrationId, teamId: registrationId },
    });
    expect(state.db.teams.get(tournamentId).get(registrationId)).toMatchObject({
      userUid: UID,
      teamName: TEAM.teamName,
      paymentId: ok.gatewayPaymentId,
    });
    expect(state.db.registrations.get(registrationId)).toMatchObject({
      status: 'registered',
      teamId: registrationId,
      paymentId: ok.gatewayPaymentId,
    });
    expect(state.db.tournaments.get(tournamentId).registeredTeams).toBe(1);

    expect(state.notified).toEqual([['registered', TEAM.teamName]]);

    // Repeats change nothing.
    const again = await status(res.body);
    expect(again.body.data.result.teamId).toBe(registrationId);
    expect(state.db.tournaments.get(tournamentId).registeredTeams).toBe(1);
    // Only the payer (or an admin) may read the payment.
    expect((await status(res.body, OTHER_USER)).status).toBe(403);
    expect((await status(res.body, ADMIN)).status).toBe(200);
    expect((await request(app).get(`/api/payments/${paymentId}`)).status).toBe(401);
  });

  it('a registration made before the payments platform is still confirmed (webhook path)', async () => {
    const { tournamentId } = (await createTournament()).body;
    state.db.registrations.set('order_OLD', {
      tournamentId,
      teamName: 'Old Team',
      captainName: 'Old Captain',
      captainPhone: '9000000003',
      players: [],
      amount: 500,
      orderId: 'order_OLD',
      createdAt: new Date().toISOString(),
    });
    const result = await tournamentRegistrationService.confirmRegistration('order_OLD', 'pay_OLD', {
      tournamentId,
    });
    expect(result).toEqual({ status: 'registered', teamId: 'order_OLD' });
    expect(state.db.teams.get(tournamentId).get('order_OLD').userUid).toBeUndefined();
  });
});

describe('My registrations', () => {
  it('lists only the caller registrations, newest first, with tournament basics', async () => {
    const a = (await createTournament()).body.tournamentId;
    const b = (await createTournament({ ...NEW_TOURNAMENT, name: 'Test Cup 2', maxTeams: 1 })).body
      .tournamentId;
    const paid = (await register(a)).body;
    await pay(paid);
    const pending = (await register(b)).body.registrationId;
    await register(a, OTHER_USER); // someone else's

    expect((await request(app).get('/api/tournaments/my-registrations')).status).toBe(401);
    const res = await request(app).get('/api/tournaments/my-registrations').set(USER);
    expect(res.status).toBe(200);
    expect(res.body.registrations).toEqual([
      expect.objectContaining({
        registrationId: pending,
        status: 'pending',
        paymentStatus: 'pending',
        teamName: TEAM.teamName,
        registrationFee: 500,
        tournament: expect.objectContaining({ id: b, name: 'Test Cup 2' }),
      }),
      expect.objectContaining({
        registrationId: paid.registrationId,
        status: 'registered',
        paymentStatus: 'paid',
        tournament: {
          id: a,
          name: 'Test Cup',
          sport: 'football',
          venue: 'Test Arena',
          startDate: '2027-01-10T00:00:00.000Z',
          endDate: '2027-01-12T00:00:00.000Z',
          image: 'https://example.com/cup.jpg',
          status: 'upcoming',
        },
      }),
    ]);
  });

  it('a refunded registration (tournament filled up) shows as refunded', async () => {
    const id = (await createTournament({ ...NEW_TOURNAMENT, maxTeams: 1 })).body.tournamentId;
    const mine = (await register(id)).body;
    // My seat hold runs out; someone else takes the seat and pays; I pay late.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 31 * 60_000);
    await pay((await register(id, OTHER_USER)).body, OTHER_USER);
    const res = await pay(mine);
    expect(res.body.data.payment).toMatchObject({
      status: 'refunded',
      rejectReason: 'Tournament full',
    });
    expect(rzp.calls.refund).toBe(1);
    const [listed] = (await request(app).get('/api/tournaments/my-registrations').set(USER)).body
      .registrations;
    expect(listed).toMatchObject({
      registrationId: mine.registrationId,
      status: 'refunded',
      paymentStatus: 'refunded',
    });
  });

  it('detail: full registration and tournament for the owner; 404 / 403 otherwise', async () => {
    const id = (await createTournament()).body.tournamentId;
    const registration = (await register(id)).body;
    const { gatewayPaymentId } = await pay(registration);
    const { registrationId, orderId } = registration;
    const url = `/api/tournaments/my-registrations/${registrationId}`;

    expect((await request(app).get(url)).status).toBe(401);
    expect((await request(app).get(url).set(OTHER_USER)).status).toBe(403);
    const missing = await request(app)
      .get('/api/tournaments/my-registrations/order_NONE')
      .set(USER);
    expect([missing.status, missing.body]).toEqual([404, { error: 'Registration not found' }]);

    const res = await request(app).get(url).set(USER);
    expect(res.status).toBe(200);
    expect(res.body.registration).toMatchObject({
      registrationId,
      tournamentId: id,
      teamId: registrationId,
      status: 'registered',
      paymentStatus: 'paid',
      teamName: TEAM.teamName,
      captainName: TEAM.captainName,
      captainPhone: TEAM.captainPhone,
      players: [
        { name: 'Test Player', phone: '9000000002' },
        { name: 'Test Player 2', phone: null },
      ],
      registrationFee: 500,
      payment: { orderId, paymentId: gatewayPaymentId, amount: 500, currency: 'INR' },
    });
    expect(res.body.tournament).toMatchObject({
      id,
      rules: 'No sliding tackles',
      prizePool: 10000,
      venue: 'Test Arena',
      startDate: '2027-01-10T00:00:00.000Z',
      endDate: '2027-01-12T00:00:00.000Z',
      org: ORG,
    });
  });
});

describe('payment webhook: every post-payment case', () => {
  const setup = async (tournament = {}) => {
    const id = (await createTournament({ ...NEW_TOURNAMENT, ...tournament })).body.tournamentId;
    const registration = (await register(id)).body;
    return { id, registration };
  };
  const reg = (registration) => state.db.registrations.get(registration.registrationId);
  const teamCount = (id) => state.db.teams.get(id)?.size ?? 0;

  it('a forged signature is refused and changes nothing', async () => {
    const { id, registration } = await setup();
    const paid = rzp.pay(registration.orderId);
    const res = await paymentEvent('payment.captured', paid, { secret: 'not-the-secret' });
    expect(res.status).toBe(400);
    expect(teamCount(id)).toBe(0);
    expect(reg(registration).status).toBe('pending');
  });

  it('a redelivered event is processed once (duplicate)', async () => {
    const { id, registration } = await setup();
    const paid = rzp.pay(registration.orderId);
    const first = await paymentEvent('payment.captured', paid, { eventId: 'evt_same' });
    const again = await paymentEvent('payment.captured', paid, { eventId: 'evt_same' });
    expect(first.body.data.status).toBe('fulfilled');
    expect([again.status, again.body.data.status]).toEqual([200, 'duplicate']);
    expect(teamCount(id)).toBe(1);
    expect(state.db.tournaments.get(id).registeredTeams).toBe(1);
    expect(state.notified).toEqual([['registered', TEAM.teamName]]);
  });

  it('the same capture under another event id is recognised (idempotent capture)', async () => {
    const { id, registration } = await setup();
    const paid = rzp.pay(registration.orderId);
    await paymentEvent('payment.captured', paid);
    const second = await paymentEvent('payment.captured', paid);
    expect(second.body.data.status).toBe('fulfilled');
    expect(state.db.tournaments.get(id).registeredTeams).toBe(1);
    expect(state.notified).toHaveLength(1);
  });

  it('an event still being processed answers 409, so Razorpay delivers it again', async () => {
    const { id, registration } = await setup();
    const paid = rzp.pay(registration.orderId);
    await paymentEventsRepository.claim('razorpay', 'evt_busy', { type: 'payment.captured' });
    const busy = await paymentEvent('payment.captured', paid, { eventId: 'evt_busy' });
    expect(busy.status).toBe(409);
    expect(teamCount(id)).toBe(0);

    // The running delivery failed; Razorpay's next delivery does the work.
    await paymentEventsRepository.finish('razorpay', 'evt_busy', { status: 'failed' });
    const retry = await paymentEvent('payment.captured', paid, { eventId: 'evt_busy' });
    expect([retry.status, retry.body.data.status]).toEqual([200, 'fulfilled']);
    expect(teamCount(id)).toBe(1);
  });

  it('a processing error answers 500; the redelivery completes the registration', async () => {
    const { id, registration } = await setup();
    const paid = rzp.pay(registration.orderId);
    vi.spyOn(tournamentsRepository, 'findById').mockRejectedValueOnce(new Error('db down'));
    const failed = await paymentEvent('payment.captured', paid, { eventId: 'evt_err' });
    expect(failed.status).toBe(500);
    expect(teamCount(id)).toBe(0);
    expect(reg(registration).status).toBe('pending');

    const retry = await paymentEvent('payment.captured', paid, { eventId: 'evt_err' });
    expect(retry.body.data.status).toBe('fulfilled');
    expect(teamCount(id)).toBe(1);
  });

  it('a late payment.captured whose payment is now refunded is acknowledged (no 500 loop)', async () => {
    const { id, registration } = await setup({ maxTeams: 1 });
    state.db.tournaments.get(id).registeredTeams = 1; // full: the payment is refunded
    const res = await pay(registration);
    expect(res.body.data.payment.status).toBe('refunded');
    expect(res.paid.status).toBe('refunded'); // the gateway's payment now says refunded
    const late = await paymentEvent('payment.captured', res.paid);
    expect([late.status, late.body.data.status]).toEqual([200, 'refunded']);
    expect(rzp.calls.refund).toBe(1);
  });

  it('an event that can never be processed is acknowledged and recorded as rejected', async () => {
    const { registration } = await setup();
    const paid = rzp.pay(registration.orderId);
    const { paymentService } = await import('#src/modules/payments/payment.service.js');
    const { BadRequestError } = await import('#src/core/errors/index.js');
    vi.spyOn(paymentService, 'handleCapture').mockRejectedValueOnce(
      new BadRequestError('The payment does not belong to this order'),
    );
    const res = await paymentEvent('payment.captured', paid, { eventId: 'evt_poison' });
    expect([res.status, res.body.data.status]).toEqual([200, 'rejected']);
    // A redelivery is not processed again.
    const again = await paymentEvent('payment.captured', paid, { eventId: 'evt_poison' });
    expect(again.body.data.status).toBe('duplicate');
  });

  it('payment.authorized is acknowledged and changes nothing (captured follows)', async () => {
    const { id, registration } = await setup();
    const authorized = rzp.pay(registration.orderId, { status: 'authorized' });
    const res = await paymentEvent('payment.authorized', authorized);
    expect([res.status, res.body.data.status]).toEqual([200, 'awaiting_capture']);
    expect(teamCount(id)).toBe(0);
    expect(reg(registration).status).toBe('pending');
  });

  it('payment.failed is recorded; the customer retries on the same order and succeeds', async () => {
    const { id, registration } = await setup();
    const declined = rzp.pay(registration.orderId, {
      status: 'failed',
      errorReason: 'Payment declined by bank',
    });
    const res = await paymentEvent('payment.failed', declined);
    expect(res.body.data.status).toBe('recorded');
    const after = await status(registration);
    expect(after.body.data.payment.status).toBe('created');
    expect(reg(registration).status).toBe('pending');

    const ok = await pay(registration);
    expect(ok.body.data.payment.status).toBe('fulfilled');
    expect(teamCount(id)).toBe(1);
  });

  it('webhook lost: the status read asks Razorpay and completes the payment', async () => {
    const { id, registration } = await setup();
    rzp.pay(registration.orderId); // paid, but no webhook arrives
    const spy = vi.spyOn(rzp.orders, 'fetchPayments');
    const res = await status(registration);
    expect(res.body.data).toMatchObject({
      payment: { status: 'fulfilled' },
      result: { registrationId: registration.registrationId, teamId: registration.registrationId },
    });
    expect(teamCount(id)).toBe(1);
    expect(spy).toHaveBeenCalledTimes(1);

    // The webhook arriving afterwards changes nothing.
    const late = await paymentEvent('payment.captured', [...rzp.payments_.values()][0]);
    expect(late.body.data.status).toBe('fulfilled');
    expect(state.db.tournaments.get(id).registeredTeams).toBe(1);
  });

  it('the status read asks Razorpay at most once per 10 seconds per payment', async () => {
    const { registration } = await setup();
    const spy = vi.spyOn(rzp.orders, 'fetchPayments');
    await status(registration);
    await status(registration);
    await status(registration);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('a Razorpay error during the status read still returns the stored status', async () => {
    const { registration } = await setup();
    vi.spyOn(rzp.orders, 'fetchPayments').mockRejectedValueOnce(new Error('gateway down'));
    const res = await status(registration);
    expect([res.status, res.body.data.payment.status]).toEqual([200, 'created']);
  });

  it('never paid: the registration expires (status read after expiresAt, or the job)', async () => {
    const { registration } = await setup();
    const { registration: other } = await setup({ name: 'Other Cup' });
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 31 * 60_000);

    const res = await status(registration);
    expect(res.body.data.payment.status).toBe('expired');
    expect(reg(registration).status).toBe('expired');

    await reconcileService.runDueJobs();
    expect(reg(other).status).toBe('expired');
    const [listed] = (await request(app).get('/api/tournaments/my-registrations').set(USER)).body
      .registrations;
    expect(listed).toMatchObject({ status: 'expired', paymentStatus: 'expired' });
  });

  it('paid after the registration expired: still added while there is room', async () => {
    const { id, registration } = await setup();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 31 * 60_000);
    await status(registration);
    expect(reg(registration).status).toBe('expired');

    const ok = await pay(registration);
    expect(ok.body.data.payment.status).toBe('fulfilled');
    expect(reg(registration).status).toBe('registered');
    expect(teamCount(id)).toBe(1);
  });

  it('paid after the hold ran out and the seat went to someone else: refunded, captain told', async () => {
    const id = (await createTournament({ ...NEW_TOURNAMENT, maxTeams: 1 })).body.tournamentId;
    const mine = (await register(id)).body;
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 31 * 60_000);
    const theirs = (await register(id, OTHER_USER)).body; // my hold has expired: seat free
    await pay(theirs, OTHER_USER);
    const res = await pay(mine);
    expect(res.hook.body.data.status).toBe('refunded');
    expect(res.body.data.payment).toMatchObject({
      status: 'refunded',
      rejectReason: 'Tournament full',
      refundedPaise: 50000,
    });
    expect(reg(mine)).toMatchObject({
      status: 'refunded',
      refundReason: 'Tournament full',
      refundStatus: 'processed',
    });
    expect(teamCount(id)).toBe(1);
    expect(state.notified).toContainEqual([
      'refunded',
      'the tournament filled up while you were paying',
    ]);
  });

  it('paid late while the last seat is held by someone still paying: refunded', async () => {
    const id = (await createTournament({ ...NEW_TOURNAMENT, maxTeams: 1 })).body.tournamentId;
    const mine = (await register(id)).body;
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 31 * 60_000);
    await register(id, OTHER_USER); // holds the seat, not paid yet
    const res = await pay(mine);
    expect(res.body.data.payment).toMatchObject({ rejectReason: 'Tournament full' });
    expect(teamCount(id)).toBe(0);
  });

  it('registration closed while paying: refunded', async () => {
    const { id, registration } = await setup();
    state.db.tournaments.get(id).status = 'ongoing';
    const res = await pay(registration);
    expect(res.body.data.payment).toMatchObject({
      status: 'refunded',
      rejectReason: 'Registration closed',
    });
    expect(teamCount(id)).toBe(0);
  });

  it('a double tap resumes the same registration and order (one seat, one order)', async () => {
    const { id, registration } = await setup();
    const again = await register(id, USER, { ...TEAM, teamName: 'Renamed Strikers' });
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({
      registrationId: registration.registrationId,
      orderId: registration.orderId,
    });
    expect(rzp.calls.createOrder).toBe(1);
    expect(Object.keys(state.db.tournaments.get(id).holds)).toEqual([registration.registrationId]);
    expect(reg(registration).teamName).toBe('Renamed Strikers'); // latest details kept
    expect((await pay(registration)).body.data.payment.status).toBe('fulfilled');
    expect(teamCount(id)).toBe(1);
  });

  it('two registrations by one user (the first hold ran out) both paid: the second is refunded', async () => {
    const { id, registration } = await setup();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 31 * 60_000);
    const second = (await register(id)).body;
    expect(second.registrationId).not.toBe(registration.registrationId);
    expect((await pay(registration)).body.data.payment.status).toBe('fulfilled');
    const res = await pay(second);
    expect(res.body.data.payment).toMatchObject({
      status: 'refunded',
      rejectReason: 'Already registered',
    });
    expect(teamCount(id)).toBe(1);
  });

  it('paid twice on the same order: one team, the extra payment refunded', async () => {
    const { id, registration } = await setup();
    await pay(registration);
    const extra = rzp.pay(registration.orderId);
    const res = await paymentEvent('payment.captured', extra);
    expect(res.status).toBe(200);
    expect(teamCount(id)).toBe(1);
    const { payment } = (await status(registration)).body.data;
    expect(payment.status).toBe('fulfilled');
    expect(payment.refunds).toEqual([
      expect.objectContaining({ amountPaise: 50000, reason: 'Paid twice for the same order' }),
    ]);
    expect(reg(registration).status).toBe('registered');
  });

  it('paid a different amount than the order: refunded, registration shows the refund', async () => {
    const { id, registration } = await setup();
    const res = await pay(registration, USER, { amount: 100 });
    expect(res.body.data.payment).toMatchObject({
      status: 'refunded',
      rejectReason: 'Paid amount does not match the order',
    });
    expect(teamCount(id)).toBe(0);
    expect(reg(registration)).toMatchObject({ status: 'refunded', refundStatus: 'processed' });
  });

  it('refund progress: pending until refund.processed arrives (shown in My registrations)', async () => {
    rzp.refundStatus = 'pending';
    const { id } = await setup({ maxTeams: 1 });
    state.db.tournaments.get(id).registeredTeams = 1; // full
    const mine = [...state.db.registrations.keys()][0];
    const registration = {
      registrationId: mine,
      paymentId: mine,
      orderId: reg({ registrationId: mine }).orderId,
    };
    await pay(registration);
    expect(reg(registration).refundStatus).toBe('pending');
    const listed = async () =>
      (await request(app).get('/api/tournaments/my-registrations').set(USER)).body.registrations[0];
    expect(await listed()).toMatchObject({ status: 'refunded', paymentStatus: 'refund_pending' });

    const refund = [...rzp.refunds_.values()][0];
    const done = await webhook('refund.processed', {
      refund: { entity: { ...refund, status: 'processed' } },
    });
    expect(done.status).toBe(200);
    expect(reg(registration)).toMatchObject({ refundStatus: 'processed', refundId: refund.id });
    expect(await listed()).toMatchObject({ paymentStatus: 'refunded' });
    const detail = await request(app).get(`/api/tournaments/my-registrations/${mine}`).set(USER);
    expect(detail.body.registration.payment).toMatchObject({
      refundId: refund.id,
      refundReason: 'Tournament full',
      refundStatus: 'processed',
    });
  });

  it('a refund Razorpay refuses is retried by the payments job', async () => {
    const { id, registration } = await setup();
    state.db.tournaments.get(id).status = 'completed';
    rzp.failRefunds(1);
    const res = await pay(registration);
    expect(res.body.data.payment.status).toBe('rejected');
    expect(reg(registration).refundStatus).toBe('pending');

    await reconcileService.runDueJobs({ now: new Date(Date.now() + 60 * 60_000) });
    expect((await status(registration)).body.data.payment.status).toBe('refunded');
    expect(reg(registration).refundStatus).toBe('processed');
  });
});

describe('seats: held while paying', () => {
  const view = async (id) => (await request(app).get(`/api/tournaments/${id}`)).body.tournament;
  const holds = (id) => Object.keys(state.db.tournaments.get(id).holds ?? {});
  const teamCount = (id) => state.db.teams.get(id)?.size ?? 0;

  it('the listing and details show slotsLeft and heldTeams, never the holds', async () => {
    const id = (await createTournament({ ...NEW_TOURNAMENT, maxTeams: 3 })).body.tournamentId;
    expect(await view(id)).toMatchObject({ registeredTeams: 0, heldTeams: 0, slotsLeft: 3 });
    const registration = (await register(id)).body;
    const details = await view(id);
    expect(details).toMatchObject({ registeredTeams: 0, heldTeams: 1, slotsLeft: 2 });
    expect(details.holds).toBeUndefined();
    const [listed] = (await request(app).get('/api/tournaments')).body.tournaments;
    expect(listed).toMatchObject({ heldTeams: 1, slotsLeft: 2 });
    expect(listed.holds).toBeUndefined();

    await pay(registration);
    expect(await view(id)).toMatchObject({ registeredTeams: 1, heldTeams: 0, slotsLeft: 2 });
    expect(holds(id)).toEqual([]);
  });

  it('nobody else can start paying for the last seat while it is held', async () => {
    const id = (await createTournament({ ...NEW_TOURNAMENT, maxTeams: 1 })).body.tournamentId;
    await register(id);
    const blocked = await register(id, OTHER_USER);
    expect([blocked.status, blocked.body]).toEqual([400, { error: 'Tournament is full' }]);
    expect(rzp.calls.createOrder).toBe(1);
    expect((await view(id)).slotsLeft).toBe(0);
  });

  it('an abandoned checkout frees its seat when the hold runs out (no job needed)', async () => {
    const id = (await createTournament({ ...NEW_TOURNAMENT, maxTeams: 1 })).body.tournamentId;
    const abandoned = (await register(id)).body;
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 31 * 60_000);
    expect((await view(id)).slotsLeft).toBe(1);
    const theirs = await register(id, OTHER_USER);
    expect(theirs.status).toBe(200);
    expect(holds(id)).toEqual([theirs.body.registrationId]); // the expired hold was pruned
    expect(abandoned.registrationId).not.toBe(theirs.body.registrationId);
  });

  it('a seat is released when its payment expires or is refunded', async () => {
    const id = (await createTournament({ ...NEW_TOURNAMENT, maxTeams: 3 })).body.tournamentId;
    const expiring = (await register(id)).body;
    const refunded = (await register(id, OTHER_USER)).body;
    expect(holds(id)).toHaveLength(2);

    state.db.tournaments.get(id).status = 'ongoing'; // closes while OTHER pays
    await pay(refunded, OTHER_USER);
    expect(holds(id)).toEqual([expiring.registrationId]);

    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 31 * 60_000);
    await status(expiring); // the status read expires it
    expect(holds(id)).toEqual([]);
  });

  it('My registrations shows the payment deadline, and an unpaid one as expired after it', async () => {
    const id = (await createTournament()).body.tournamentId;
    const registration = (await register(id)).body;
    const list = async () =>
      (await request(app).get('/api/tournaments/my-registrations').set(USER)).body.registrations[0];
    expect(await list()).toMatchObject({
      status: 'pending',
      expiresAt: registration.expiresAt,
    });
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 31 * 60_000);
    const later = await list(); // before any job or status read
    expect(later).toMatchObject({ status: 'expired', paymentStatus: 'expired' });
    expect(later.expiresAt).toBeUndefined();
  });

  it('old web app payments cannot take a seat held by an app user', async () => {
    const id = (await createTournament({ ...NEW_TOURNAMENT, maxTeams: 1 })).body.tournamentId;
    await register(id); // holds the only seat
    state.db.registrations.set('order_OLDWEB', {
      tournamentId: id,
      teamName: 'Web Team',
      captainName: 'Web Captain',
      captainPhone: '9000000009',
      players: [],
      amount: 500,
      orderId: 'order_OLDWEB',
      createdAt: new Date().toISOString(),
    });
    const result = await tournamentRegistrationService.confirmRegistration(
      'order_OLDWEB',
      'pay_OLDWEB',
      { tournamentId: id },
    );
    expect(result).toEqual({ status: 'refunded', reason: 'full' });
    expect(teamCount(id)).toBe(0);
  });
});

describe('cancel: Checkout closed without paying', () => {
  const cancel = (registration, auth = USER) =>
    request(app).post(`/api/payments/${registration.paymentId}/cancel`).set(auth);
  const view = async (id) => (await request(app).get(`/api/tournaments/${id}`)).body.tournament;
  const reg = (registration) => state.db.registrations.get(registration.registrationId);
  const teamCount = (id) => state.db.teams.get(id)?.size ?? 0;

  it('releases the seat at once, so someone else can register', async () => {
    const id = (await createTournament({ ...NEW_TOURNAMENT, maxTeams: 1 })).body.tournamentId;
    const mine = (await register(id)).body;
    expect((await register(id, OTHER_USER)).status).toBe(400); // seat held

    const res = await cancel(mine);
    expect(res.status).toBe(200);
    expect(res.body.data.payment).toMatchObject({
      status: 'expired',
      cancelledAt: expect.any(String),
    });
    expect(reg(mine)).toMatchObject({ status: 'expired', cancelledAt: expect.any(String) });
    expect(await view(id)).toMatchObject({ heldTeams: 0, slotsLeft: 1 });
    expect((await register(id, OTHER_USER)).status).toBe(200);
  });

  it('is idempotent, and only the payer (or an admin) may cancel', async () => {
    const { registration } = await (async () => {
      const id = (await createTournament()).body.tournamentId;
      return { registration: (await register(id)).body };
    })();
    expect((await request(app).post(`/api/payments/${registration.paymentId}/cancel`)).status).toBe(
      401,
    );
    expect((await cancel(registration, OTHER_USER)).status).toBe(403);
    expect((await cancel(registration)).body.data.payment.status).toBe('expired');
    const again = await cancel(registration);
    expect([again.status, again.body.data.payment.status]).toEqual([200, 'expired']);
  });

  it('closed after the money went through: completes the registration instead', async () => {
    const id = (await createTournament()).body.tournamentId;
    const mine = (await register(id)).body;
    rzp.pay(mine.orderId); // e.g. UPI approved in the bank app; no webhook yet
    const res = await cancel(mine);
    expect(res.body.data).toMatchObject({
      payment: { status: 'fulfilled', cancelledAt: null },
      result: { teamId: mine.registrationId },
    });
    expect(teamCount(id)).toBe(1);
  });

  it('a payment still being authorized is not cancelled (409, keep polling)', async () => {
    const id = (await createTournament()).body.tournamentId;
    const mine = (await register(id)).body;
    rzp.pay(mine.orderId, { status: 'authorized' });
    const res = await cancel(mine);
    expect(res.status).toBe(409);
    expect(reg(mine).status).toBe('pending');
    expect((await view(id)).heldTeams).toBe(1);
  });

  it('nothing is cancelled when Razorpay cannot be asked (502); the hold still expires', async () => {
    const id = (await createTournament()).body.tournamentId;
    const mine = (await register(id)).body;
    vi.spyOn(rzp.orders, 'fetchPayments').mockRejectedValueOnce(new Error('gateway down'));
    expect((await cancel(mine)).status).toBe(502);
    expect(reg(mine).status).toBe('pending');
  });

  it('a payment arriving after the cancel: registered if a seat is free, else refunded', async () => {
    const id = (await createTournament({ ...NEW_TOURNAMENT, maxTeams: 1 })).body.tournamentId;
    const mine = (await register(id)).body;
    await cancel(mine);
    expect((await pay(mine)).body.data.payment.status).toBe('fulfilled'); // seat still free

    const other = (await createTournament({ ...NEW_TOURNAMENT, maxTeams: 1 })).body.tournamentId;
    const late = (await register(other)).body;
    await cancel(late);
    await pay((await register(other, OTHER_USER)).body, OTHER_USER); // seat taken meanwhile
    expect((await pay(late)).body.data.payment).toMatchObject({
      status: 'refunded',
      rejectReason: 'Tournament full',
    });
  });

  it('tapping Pay again after cancelling starts a new registration and order', async () => {
    const id = (await createTournament()).body.tournamentId;
    const first = (await register(id)).body;
    await cancel(first);
    const second = (await register(id)).body;
    expect(second.registrationId).not.toBe(first.registrationId);
    expect(second.orderId).not.toBe(first.orderId);
    expect((await view(id)).heldTeams).toBe(1);
  });
});

describe('public routes unchanged', () => {
  it('GET /:id/teams hides phone numbers from the public and shows them to admins', async () => {
    const id = (await createTournament()).body.tournamentId;
    await pay((await register(id)).body);

    const pub = await request(app).get(`/api/tournaments/${id}/teams`);
    expect(pub.status).toBe(200);
    expect(pub.body[0]).toMatchObject({ teamName: TEAM.teamName });
    expect(pub.body[0].captainPhone).toBeUndefined();
    expect(pub.body[0].players.every((p) => p.phone === undefined)).toBe(true);

    const admin = await request(app).get(`/api/tournaments/${id}/teams`).set(ADMIN);
    expect(admin.body[0]).toMatchObject({ captainPhone: TEAM.captainPhone });
    expect(admin.body[0].players[0]).toMatchObject({ phone: '9000000002' });
  });
});
