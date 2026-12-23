/**
 * Phase 1 endpoints through the real Express app against DEV Firestore (seeded fake data).
 * Only token verification is faked: "test:<role>:<uid>" tokens stand in for Firebase ID tokens
 * (real tokens are covered by `npm run dev:token` and Postman).
 */
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const WEBHOOK_SECRET = vi.hoisted(() => {
  const secret = 'integration-webhook-secret-123';
  process.env.WEBHOOK_SECRET = secret;
  return secret;
});

vi.mock('#src/infrastructure/firebase.js', async (importOriginal) => {
  const real = await importOriginal();
  return {
    ...real,
    getAdminAuth: () => ({
      verifyIdToken: async (token) => {
        const match = /^test:(admin|owner|user):(.+)$/.exec(token);
        if (!match)
          throw Object.assign(new Error('invalid token'), { code: 'auth/argument-error' });
        const [, role, uid] = match;
        return { uid, ...(role === 'admin' && { admin: true }), ...(role === 'owner' && { role }) };
      },
      verifySessionCookie: async () => {
        throw new Error('no session cookies in tests');
      },
    }),
  };
});

const { createApp } = await import('#src/app.js');
const { COLLECTIONS, collection } = await import('#src/infrastructure/collections.js');
const { signBody } = await import('#src/middlewares/webhook-signature.js');
const { FAKE, seedDataset } = await import('../fixtures/firestore-fixtures.js');

const app = createApp();
const as = (role, uid = `test${role}Uid`) => ({ Authorization: `Bearer test:${role}:${uid}` });
const ADMIN = as('admin', 'testAdminUid000000000001');
const USER = as('user', FAKE.USER_UID);
const createdTournamentIds = [];

beforeAll(async () => {
  await seedDataset();
});

afterAll(async () => {
  await Promise.all(
    createdTournamentIds.map((id) => collection(COLLECTIONS.TOURNAMENTS).doc(id).delete()),
  );
  await seedDataset(); // undo block-slot changes
});

describe('GET /api/turfs/browse and /popular (public)', () => {
  it('lists turfs with the old browse fields and today’s free slots', async () => {
    const res = await request(app).get('/api/turfs/browse');
    expect(res.status).toBe(200);
    const turf = res.body.turfs.find((t) => t.id === FAKE.TURF_ID);
    expect(turf).toMatchObject({
      name: 'Test Turf Alpha',
      city: 'Nagpur',
      availability: 'Active',
      totalSlots: 13,
      availableSlotsToday: 13,
    });
    expect(turf).not.toHaveProperty('timeSlots');

    const legacy = res.body.turfs.find((t) => t.id === FAKE.LEGACY_TURF_ID);
    expect(legacy).toMatchObject({ city: '', active: true, sport: [], availability: 'Open Now' });
    expect(legacy.price).toBe(600); // stored as the string "600"; always a number in the response
    // Location for distance sorting (web Explore, Android): { lat, lng }, or null when not set.
    expect(turf.location).toEqual({ lat: 21.1458, lng: 79.0882 });
    expect(legacy.location).toBeNull();
  });

  it('ranks turfs by their real bookings (cancelled ones not counted)', async () => {
    const res = await request(app).get('/api/turfs/popular');
    expect(res.status).toBe(200);
    expect(res.body.turfs[0]).toMatchObject({ id: FAKE.TURF_ID, totalBookings: 5 });
    expect(res.body.turfs[0].slots).toContain('9 AM - 10 AM');
  });
});

describe('GET /api/turfs/:turfId/public (turf details page)', () => {
  it('returns the listing fields and location, never bookings or the partner key', async () => {
    const res = await request(app).get(`/api/turfs/${FAKE.TURF_ID}/public`);
    expect(res.status).toBe(200);
    expect(res.body.turf).toMatchObject({
      id: FAKE.TURF_ID,
      name: 'Test Turf Alpha',
      city: 'Nagpur',
      location: { lat: 21.1458, lng: 79.0882 },
    });
    expect(typeof res.body.turf.price).toBe('number');
    expect(res.body.turf).not.toHaveProperty('timeSlots');
    expect(res.body.turf).not.toHaveProperty('hellotickApiKey');
    expect(res.body.turf).not.toHaveProperty('ownerId');
  });

  it('answers 404 in the old error shape for an unknown turf', async () => {
    const res = await request(app).get('/api/turfs/noSuchTurf123/public');
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: 'Turf not found' });
  });
});

describe('GET /api/turfs/:turfId/bookings (public booking page)', () => {
  it('returns taken slots without customer details', async () => {
    const res = await request(app).get(`/api/turfs/${FAKE.TURF_ID}/bookings?date=2026-05-23`);
    expect(res.status).toBe(200);
    expect(res.body.bookedSlots.sort()).toEqual(['5 PM - 6 PM', '9 AM - 10 AM']);
    for (const booking of res.body.bookings) {
      expect(Object.keys(booking).sort()).toEqual(
        ['daySlot', 'monthSlot', 'status', 'timeSlot', 'turfId'].sort(),
      );
    }
  });

  it('keeps the old error messages', async () => {
    const missing = await request(app).get(`/api/turfs/${FAKE.TURF_ID}/bookings`);
    expect(missing.status).toBe(400);
    expect(missing.body).toEqual({ error: 'Missing turfId or date parameter' });

    const unknown = await request(app).get(
      '/api/turfs/testTurfIdUnknown0000001/bookings?date=2026-05-23',
    );
    expect(unknown.status).toBe(404);
    expect(unknown.body).toEqual({ error: "Turf with ID 'testTurfIdUnknown0000001' not found." });
  });
});

describe('admin turf and owner routes', () => {
  it('reject anonymous callers (401) and non-admins (403)', async () => {
    for (const path of ['/api/turfs', `/api/turfs/${FAKE.TURF_ID}`, '/api/owners']) {
      expect((await request(app).get(path)).status).toBe(401);
      expect((await request(app).get(path).set(USER)).status).toBe(403);
    }
  });

  it('list full turfs with owner names for admins', async () => {
    const res = await request(app).get('/api/turfs').set(ADMIN);
    expect(res.status).toBe(200);
    const turf = res.body.turfs.find((t) => t.id === FAKE.TURF_ID);
    expect(turf.ownerName).toBe('Test Owner');
    expect(turf.timeSlots).toHaveLength(6);
    expect(turf).not.toHaveProperty('hellotickApiKey');
    expect(res.body.turfs.find((t) => t.id === FAKE.LEGACY_TURF_ID).ownerName).toBe('Unknown');
  });

  it('get one turf for admins, 404 with the old message when unknown', async () => {
    const res = await request(app).get(`/api/turfs/${FAKE.TURF_ID}`).set(ADMIN);
    expect(res.body.turf).toMatchObject({ id: FAKE.TURF_ID, ownerName: 'Test Owner' });

    const unknown = await request(app).get('/api/turfs/testTurfIdUnknown0000001').set(ADMIN);
    expect(unknown.status).toBe(404);
    expect(unknown.body).toEqual({ error: 'Turf not found' });
  });

  it('list owners in the old { uid, name, email } shape', async () => {
    const res = await request(app).get('/api/owners').set(ADMIN);
    expect(res.body.owners).toContainEqual({
      uid: FAKE.OWNER_UID,
      name: 'Test Owner',
      email: 'test.owner@example.com',
    });
  });
});

describe('tournaments', () => {
  it('lists tournaments publicly with ISO dates', async () => {
    const res = await request(app).get('/api/tournaments');
    expect(res.status).toBe(200);
    const t = res.body.tournaments.find((x) => x.id === FAKE.TOURNAMENT_ID);
    expect(t).toMatchObject({ name: 'Test Cricket Cup', startDate: '2026-01-15T00:00:00.000Z' });
  });

  it('returns one tournament publicly, same fields as the list (404 when unknown)', async () => {
    const res = await request(app).get(`/api/tournaments/${FAKE.TOURNAMENT_ID}`);
    expect(res.status).toBe(200);
    expect(res.body.tournament).toMatchObject({
      id: FAKE.TOURNAMENT_ID,
      name: 'Test Cricket Cup',
      startDate: '2026-01-15T00:00:00.000Z',
    });
    const listed = (await request(app).get('/api/tournaments')).body.tournaments.find(
      (x) => x.id === FAKE.TOURNAMENT_ID,
    );
    expect(res.body.tournament).toEqual(listed);

    const missing = await request(app).get('/api/tournaments/noSuchTournament1');
    expect(missing.status).toBe(404);
    expect(missing.body).toEqual({ error: 'Tournament not found' });
  });

  it('only lets admins create tournaments (was open to anyone)', async () => {
    const payload = {
      name: 'Test Integration Cup',
      sport: 'cricket',
      venue: 'Test Turf Alpha',
      description: 'A fake tournament created by the integration tests.',
      registrationFee: '1500',
      prizePool: '5000',
      maxTeams: '8',
      teamSize: '7',
      startDate: '2026-12-10',
      endDate: '2026-12-11',
      image: 'https://example.com/banner.jpg',
      rules: 'Standard rules apply.',
    };
    expect((await request(app).post('/api/tournaments').send(payload)).status).toBe(401);
    expect((await request(app).post('/api/tournaments').set(USER).send(payload)).status).toBe(403);

    const bad = await request(app).post('/api/tournaments').set(ADMIN).send({ name: 'x' });
    expect(bad.status).toBe(400);
    expect(bad.body).toEqual({ error: 'Invalid tournament data' });

    const res = await request(app).post('/api/tournaments').set(ADMIN).send(payload);
    expect(res.status).toBe(201);
    createdTournamentIds.push(res.body.tournamentId);
    const stored = (
      await collection(COLLECTIONS.TOURNAMENTS).doc(res.body.tournamentId).get()
    ).data();
    expect(stored).toMatchObject({ registrationFee: 1500, teamSize: 7, status: 'upcoming' });
  });

  it('stores the organizer details sent with a new tournament', async () => {
    const payload = {
      name: 'Test Organizer Cup',
      sport: 'football',
      venue: 'Test Turf Alpha',
      description: 'A fake tournament with organizer details.',
      registrationFee: 1000,
      maxTeams: 8,
      teamSize: 7,
      startDate: '2026-12-10',
      endDate: '2026-12-11',
      image: 'https://example.com/banner.jpg',
      rules: 'Standard rules apply.',
      organizerDetails: {
        name: 'Test Sports Club',
        contactPerson: 'Test Organizer',
        phone: '+910000000009',
        email: 'club@example.com',
        logo: 'https://example.com/logo.png',
      },
    };
    const bad = await request(app)
      .post('/api/tournaments')
      .set(ADMIN)
      .send({ ...payload, organizerDetails: { name: 'x', email: 'not-an-email' } });
    expect(bad.status).toBe(400);

    const res = await request(app).post('/api/tournaments').set(ADMIN).send(payload);
    expect(res.status).toBe(201);
    createdTournamentIds.push(res.body.tournamentId);
    const details = await request(app).get(`/api/tournaments/${res.body.tournamentId}`);
    expect(details.body.tournament).toMatchObject({
      organizer: 'Test Sports Club', // filled from the details for older clients
      organizerDetails: payload.organizerDetails,
    });
  });

  it('shows team phone numbers to admins only', async () => {
    const path = `/api/tournaments/${FAKE.TOURNAMENT_ID}/teams`;
    const [team] = (await request(app).get(path)).body;
    expect(team).toMatchObject({ teamName: 'Test Strikers', captainName: 'Test Captain' });
    expect(team).not.toHaveProperty('captainPhone');
    expect(team.players.every((p) => !('phone' in p) && !('Phone' in p))).toBe(true);

    const [adminTeam] = (await request(app).get(path).set(ADMIN)).body;
    expect(adminTeam.captainPhone).toBe(FAKE.PHONE);
    expect(adminTeam.players[0].phone).toBe(FAKE.PHONE);
  });
});

describe('webhooks', () => {
  it('POST /api/webhook/bookings returns taken slots', async () => {
    const res = await request(app)
      .post('/api/webhook/bookings')
      .send({ turfId: FAKE.TURF_ID, date: '2026-05-24' });
    expect(res.status).toBe(200);
    expect(res.body.bookedSlots.sort()).toEqual(['10 AM - 11 AM', '6 PM - 7 PM']);
  });

  it('POST /api/webhook/block-slot needs a valid signature, then blocks once', async () => {
    const body = JSON.stringify({
      turfId: FAKE.TURF_ID,
      date: '2026-06-02',
      timeSlot: '7 AM - 8 AM',
    });
    const send = (signature) =>
      request(app)
        .post('/api/webhook/block-slot')
        .set('Content-Type', 'application/json')
        .set('x-turfbuddie-signature', signature)
        .send(body);

    const unsigned = await send('not-a-signature');
    expect(unsigned.status).toBe(400);
    expect(unsigned.body).toEqual({ error: 'Invalid Signature' });

    const signature = signBody(Buffer.from(body), WEBHOOK_SECRET);
    const first = await send(signature);
    expect(first.status).toBe(200);
    expect(first.body).toEqual({ success: true });

    const stored = (await collection(COLLECTIONS.TURFS).doc(FAKE.TURF_ID).get()).data().timeSlots;
    expect(stored.at(-1)).toMatchObject({ daySlot: '2', monthSlot: '2 Jun', status: 'blocked' });

    const again = await send(signature);
    expect(again.status).toBe(409);
    expect(again.body).toEqual({ error: 'Slot already booked' });
  });
});
