/**
 * Phase 3 endpoints (loyalty, referrals, admin, turf writes) against DEV Firestore and the DEV
 * Storage bucket. Firebase Authentication is an in-memory fake. Everything created is
 * deleted afterwards and the seeded fake dataset is reset.
 */
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => {
  const accounts = new Map();
  let counter = 0;
  const authError = (code) => Object.assign(new Error(code), { code });
  const fakeAuth = {
    async verifyIdToken(token) {
      const match = /^test:(admin|owner|user):(.+)$/.exec(token);
      if (!match) throw authError('auth/argument-error');
      const [, role, uid] = match;
      return { uid, ...(role === 'admin' && { admin: true }), ...(role === 'owner' && { role }) };
    },
    async getUser(uid) {
      if (!accounts.has(uid)) throw authError('auth/user-not-found');
      return { ...accounts.get(uid) };
    },
    async createUser({ email, password, displayName }) {
      if ([...accounts.values()].some((a) => a.email === email)) {
        throw authError('auth/email-already-exists');
      }
      counter += 1;
      const uid = `testAuthCreatedOwner${String(counter).padStart(5, '0')}`;
      accounts.set(uid, { uid, email, password, displayName, emailVerified: false });
      return { ...accounts.get(uid) };
    },
    async updateUser(uid, updates) {
      Object.assign(accounts.get(uid), updates);
      return { ...accounts.get(uid) };
    },
    async deleteUser(uid) {
      accounts.delete(uid);
    },
    async revokeRefreshTokens(uid) {
      accounts.get(uid).revoked = true;
    },
    async setCustomUserClaims(uid, claims) {
      accounts.get(uid).customClaims = claims;
    },
  };
  return { accounts, fakeAuth };
});

vi.mock('#src/infrastructure/firebase.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getAdminAuth: () => state.fakeAuth,
}));

const { createApp } = await import('#src/app.js');
const { COLLECTIONS, collection } = await import('#src/infrastructure/collections.js');
const { deleteFile, fileExists } = await import('#src/infrastructure/storage.js');
const { bookingCreditId } = await import('#src/modules/loyalty/loyalty.service.js');
const { FAKE, seedDataset } = await import('../fixtures/firestore-fixtures.js');

const app = createApp();
const bearer = (role, uid) => ({ Authorization: `Bearer test:${role}:${uid}` });
const USER = bearer('user', FAKE.USER_UID);
const LEGACY_USER = bearer('user', FAKE.LEGACY_USER_UID);
const ADMIN = bearer('admin', FAKE.ADMIN_UID);
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
);

const created = { turfIds: [], images: [] };
const doc = (name, id) => collection(name).doc(id);
const balanceOf = async (uid) =>
  (await doc(COLLECTIONS.LOYALTY_POINTS, uid).get()).data()?.balance ?? 0;

beforeAll(async () => {
  await seedDataset();
  state.accounts.set(FAKE.ADMIN_UID, { uid: FAKE.ADMIN_UID, customClaims: { admin: true } });
  state.accounts.set(FAKE.USER_UID, { uid: FAKE.USER_UID, email: 'test.user@example.com' });
});

afterAll(async () => {
  const seededHistory = new Set(['testLoyaltyHistory000001']);
  const testUsers = [FAKE.USER_UID, FAKE.LEGACY_USER_UID];
  const history = await collection(COLLECTIONS.LOYALTY_HISTORY)
    .where('userId', 'in', testUsers)
    .get();
  await Promise.all(
    history.docs.filter((d) => !seededHistory.has(d.id)).map((d) => d.ref.delete()),
  );
  const referrals = await collection(COLLECTIONS.REFERRALS)
    .where('refereeId', '==', FAKE.LEGACY_USER_UID)
    .get();
  await Promise.all(
    referrals.docs.filter((d) => d.id !== 'testReferral000000000001').map((d) => d.ref.delete()),
  );
  await doc(COLLECTIONS.LOYALTY_POINTS, FAKE.LEGACY_USER_UID).delete();
  for (const uid of state.accounts.keys()) {
    if (uid.startsWith('testAuthCreatedOwner')) await doc(COLLECTIONS.OWNERS, uid).delete();
  }
  await Promise.all(created.turfIds.map((id) => doc(COLLECTIONS.TURFS, id).delete()));
  await Promise.all(created.images.map((url) => deleteFile(url)));
  await seedDataset();
});

describe('loyalty', () => {
  it('returns the balance and history of the caller only', async () => {
    // available = balance minus points reserved by checkouts being paid (none here).
    expect((await request(app).get('/api/loyalty/points').set(USER)).body).toEqual({
      balance: 125,
      available: 125,
    });
    const history = (await request(app).get('/api/loyalty/history').set(USER)).body;
    expect(history[0]).toMatchObject({ reason: 'Welcome bonus', amount: 25, type: 'credit' });
    expect(history[0].timestamp).toHaveProperty('_seconds'); // stored shape, as before
    expect((await request(app).get('/api/loyalty/points')).status).toBe(401);
  });

  it('credits points only for the caller’s real paid booking, counted by the server, once', async () => {
    const add = (headers, body) => request(app).post('/api/loyalty/add').set(headers).send(body);

    expect((await add(USER, { slots: 1 })).status).toBe(400); // paymentId now required
    const cancelled = await add(USER, { slots: 1, paymentId: 'pay_TEST0000000003' });
    expect(cancelled.body).toEqual({ error: 'No paid booking found for this payment.' });
    const someoneElses = await add(USER, { slots: 1, paymentId: 'pay_TEST0000000002' });
    expect(someoneElses.status).toBe(400);

    const ok = await add(USER, { slots: 99, paymentId: 'pay_TEST0000000001' });
    expect(ok.body).toEqual({ status: 'success', pointsAdded: 25 }); // not 99 x 25
    expect(await balanceOf(FAKE.USER_UID)).toBe(150);
    const entry = (
      await doc(COLLECTIONS.LOYALTY_HISTORY, bookingCreditId('pay_TEST0000000001')).get()
    ).data();
    expect(entry).toMatchObject({ amount: 25, transactionId: 'pay_TEST0000000001' });

    const again = await add(USER, { slots: 1, paymentId: 'pay_TEST0000000001' });
    expect(again.status).toBe(409);
    expect(await balanceOf(FAKE.USER_UID)).toBe(150);
  });

  it('redeems points within the balance', async () => {
    const redeem = (headers, pointsToRedeem) =>
      request(app).post('/api/loyalty/redeem').set(headers).send({ pointsToRedeem });

    expect((await redeem(USER, 50)).body).toEqual({ status: 'success', pointsRedeemed: 50 });
    expect(await balanceOf(FAKE.USER_UID)).toBe(100);
    expect((await redeem(USER, 10_000)).body).toEqual({ error: 'Insufficient loyalty points.' });
    expect((await redeem(ADMIN, 5)).body).toEqual({
      error: 'User does not have a loyalty account.',
    });
    expect((await redeem(USER, 2.5)).body).toEqual({
      error: 'Invalid number of points to redeem.',
    });
  });
});

describe('referrals', () => {
  it('shows the caller’s code and who they referred', async () => {
    const res = await request(app).get('/api/referrals').set(USER);
    expect(res.body.referralCode).toBe('TESTCODE1');
    expect(res.body.referralsHistory[0]).toMatchObject({
      refereeName: 'Legacy Test User',
      status: 'completed',
      timestamp: '2025-08-20T00:00:00.000Z',
    });
  });

  it('applies a code once and credits both users with matching balance and history', async () => {
    const before = await balanceOf(FAKE.USER_UID);
    const apply = (headers, referralCode) =>
      request(app).post('/api/referrals').set(headers).send({ referralCode });

    expect((await apply(LEGACY_USER, '')).body).toEqual({ error: 'Referral code is required' });
    expect((await apply(LEGACY_USER, 'NOPE1234')).body).toEqual({ error: 'Invalid referral code' });
    expect((await apply(USER, 'testcode1')).body).toEqual({ error: 'You cannot refer yourself' });

    const ok = await apply(LEGACY_USER, 'testcode1');
    expect(ok.body).toEqual({ message: 'Referral applied successfully!' });
    expect(await balanceOf(FAKE.USER_UID)).toBe(before + 100);
    expect(await balanceOf(FAKE.LEGACY_USER_UID)).toBe(25);
    expect((await doc(COLLECTIONS.USERS, FAKE.LEGACY_USER_UID).get()).data().referredBy).toBe(
      FAKE.USER_UID,
    );

    const refereeHistory = await collection(COLLECTIONS.LOYALTY_HISTORY)
      .where('userId', '==', FAKE.LEGACY_USER_UID)
      .get();
    expect(refereeHistory.docs.map((d) => d.data().amount)).toEqual([25]); // same as the balance

    expect((await apply(LEGACY_USER, 'TESTCODE1')).body).toEqual({
      error: 'You have already been referred',
    });
  });
});

describe('admin', () => {
  it('rejects non-admins on every admin route', async () => {
    for (const [method, path] of [
      ['get', '/api/admin/owners'],
      ['post', '/api/admin/owners'],
      ['get', '/api/admin/users'],
      ['get', `/api/admin/users/${FAKE.USER_UID}/bookings`],
      ['post', `/api/admin/users/${FAKE.USER_UID}/reset-password`],
    ]) {
      expect((await request(app)[method](path)).status).toBe(401);
      expect((await request(app)[method](path).set(USER)).status).toBe(403);
    }
  });

  it('lists owners with their turfs', async () => {
    const { owners } = (await request(app).get('/api/admin/owners').set(ADMIN)).body;
    expect(owners.find((o) => o.uid === FAKE.OWNER_UID)).toMatchObject({
      name: 'Test Owner',
      createdBy: 'self',
      createdAt: '2025-08-15T00:00:00.000Z',
      turfs: [{ id: FAKE.TURF_ID, name: 'Test Turf Alpha' }],
    });
  });

  it('creates an owner account with the owner claim and assigns turfs', async () => {
    const createOwner = (body) => request(app).post('/api/admin/owners').set(ADMIN).send(body);
    const valid = {
      name: 'Created Owner',
      email: 'Test.Created.Owner@example.com',
      password: 'secret123',
      mobile: '9000000301',
      city: 'Nagpur',
      turfIds: [FAKE.LEGACY_TURF_ID],
    };

    expect((await createOwner({ ...valid, email: 'not-an-email' })).body).toEqual({
      error: 'Enter a valid email',
    });

    const res = await createOwner(valid);
    expect(res.status).toBe(201);
    const { uid } = res.body.owner;
    expect(res.body.owner).toMatchObject({
      email: 'test.created.owner@example.com',
      createdBy: 'admin',
      turfIds: [FAKE.LEGACY_TURF_ID],
    });
    expect(state.accounts.get(uid).customClaims).toEqual({ role: 'owner' });

    const ownerDoc = (await doc(COLLECTIONS.OWNERS, uid).get()).data();
    expect(ownerDoc).toMatchObject({
      role: 'owner',
      mobile: '9000000301',
      city: 'Nagpur',
      createdBy: 'admin',
    });
    expect(ownerDoc).not.toHaveProperty('password');
    expect((await doc(COLLECTIONS.TURFS, FAKE.LEGACY_TURF_ID).get()).data().ownerId).toBe(uid);

    expect((await createOwner(valid)).status).toBe(409);

    const accountsBefore = state.accounts.size;
    const missingTurf = await createOwner({
      ...valid,
      email: 'other.owner@example.com',
      turfIds: ['testTurfIdMissing0000001'],
    });
    expect(missingTurf.body).toEqual({ error: 'Turf not found: testTurfIdMissing0000001' });
    expect(state.accounts.size).toBe(accountsBefore); // account rolled back
  });

  it('lists all users and owners, newest first', async () => {
    const { users } = (await request(app).get('/api/admin/users').set(ADMIN)).body;
    expect(users.find((u) => u.uid === FAKE.OWNER_UID).type).toBe('owner');
    expect(users.find((u) => u.uid === FAKE.USER_UID)).toMatchObject({
      type: 'user',
      name: 'Test User',
    });
  });

  it('splits a user’s bookings by the day they are played', async () => {
    const res = await request(app).get(`/api/admin/users/${FAKE.USER_UID}/bookings`).set(ADMIN);
    expect(res.body.totalBookings).toBe(3);
    expect(res.body.upcomingBookings).toHaveLength(0); // all played in May 2026
    expect(res.body.pastBookings[0]).toMatchObject({
      turfName: 'Test Turf Alpha',
      date: '2026-05-23T00:00:00.000Z',
      bookedAt: '2026-05-20T10:00:00.000Z',
    });
  });

  it('GET /api/bookings/me: only the caller bookings, with turf details', async () => {
    expect((await request(app).get('/api/bookings/me')).status).toBe(401);
    const res = await request(app).get('/api/bookings/me').set(USER);
    expect(res.status).toBe(200);
    const { upcoming, past, total } = res.body.data;
    expect(total).toBe(3); // online, cancelled and split bookings of the fake user (May 2026)
    expect(upcoming).toHaveLength(0);
    expect(past.map((b) => b.transactionId).sort()).toEqual([
      'pay_TEST0000000001',
      'pay_TEST0000000003',
      'pay_TEST0000000004',
    ]);
    expect(past.find((b) => b.transactionId === 'pay_TEST0000000001')).toMatchObject({
      turf: {
        id: FAKE.TURF_ID,
        name: 'Test Turf Alpha',
        imageurl: 'https://example.com/test-turf.jpg',
      },
      timeSlot: '9 AM - 10 AM',
      date: '2026-05-23',
      monthSlot: '23 May',
      status: 'confirmed',
      bookedAt: '2026-05-20T10:00:00.000Z',
    });
    const body = JSON.stringify(res.body);
    expect(body).not.toContain('commission');
    expect(body).not.toContain(FAKE.LEGACY_USER_UID);
  });

  it('resets passwords (not for admins) and signs the user out everywhere', async () => {
    const reset = (uid, password) =>
      request(app).post(`/api/admin/users/${uid}/reset-password`).set(ADMIN).send({ password });

    expect((await reset(FAKE.USER_UID, '123')).body).toEqual({
      error: 'Password must be at least 6 characters',
    });
    expect((await reset(FAKE.ADMIN_UID, 'newpass123')).status).toBe(403);
    expect((await reset('testUserUidUnknown000001', 'newpass123')).status).toBe(404);

    expect((await reset(FAKE.USER_UID, 'newpass123')).body).toEqual({ success: true });
    expect(state.accounts.get(FAKE.USER_UID)).toMatchObject({
      password: 'newpass123',
      revoked: true,
    });
  });
});

describe('turf create and update (multipart + image)', () => {
  const form = (req, fields) => {
    for (const [key, value] of Object.entries(fields)) {
      for (const v of [].concat(value)) req.field(key, v);
    }
    return req;
  };
  const fields = {
    name: 'Test Upload Turf',
    address: '9 Upload Road',
    city: 'Nagpur',
    price: '900',
    sport: ['Cricket', 'Football'],
    formats: '5v5',
  };

  it('requires an admin and validates the form and image', async () => {
    expect((await form(request(app).post('/api/turfs'), fields)).status).toBe(401);

    const badPrice = await form(request(app).post('/api/turfs').set(ADMIN), {
      ...fields,
      price: 'abc',
    });
    expect(badPrice.status).toBe(400);
    expect(badPrice.body.error).toBe('Price must be a positive number');

    const notImage = await form(request(app).post('/api/turfs').set(ADMIN), fields).attach(
      'image',
      Buffer.from('hello'),
      { filename: 'a.txt', contentType: 'text/plain' },
    );
    expect(notImage.body).toEqual({ error: 'Image must be a JPEG, PNG or WebP file.' });

    const unknownOwner = await form(request(app).post('/api/turfs').set(ADMIN), {
      ...fields,
      ownerId: 'testOwnerUidMissing00001',
    });
    expect(unknownOwner.body).toEqual({ error: 'Owner not found' });
  });

  it('creates a turf with an uploaded image, then replaces the image on update', async () => {
    const createdRes = await form(request(app).post('/api/turfs').set(ADMIN), {
      ...fields,
      ownerId: FAKE.OWNER_UID,
    }).attach('image', PNG, { filename: 'turf.png', contentType: 'image/png' });
    expect(createdRes.status).toBe(201);
    const turf = createdRes.body.turf;
    created.turfIds.push(turf.id);
    created.images.push(turf.imageurl);
    expect(turf).toMatchObject({
      name: 'Test Upload Turf',
      price: 900,
      city: 'Nagpur',
      sport: ['Cricket', 'Football'],
      formats: ['5v5'],
      availability: 'Open Now',
      active: true,
      ownerId: FAKE.OWNER_UID,
    });
    expect(turf.imageurl).toMatch(/^https:\/\//);
    expect(await fileExists(turf.imageurl)).toBe(true);

    const updated = await form(request(app).put(`/api/turfs/${turf.id}`).set(ADMIN), {
      ...fields,
      price: '950',
      active: 'false',
    }).attach('image', PNG, { filename: 'turf-new.png', contentType: 'image/png' });
    expect(updated.status).toBe(200);
    created.images.push(updated.body.turf.imageurl);
    expect(updated.body.turf).toMatchObject({ id: turf.id, price: 950, active: false });
    expect(updated.body.turf.imageurl).not.toBe(turf.imageurl);
    expect(await fileExists(updated.body.turf.imageurl)).toBe(true);
    expect(await fileExists(turf.imageurl)).toBe(false); // old image deleted

    const missing = await form(
      request(app).put('/api/turfs/testTurfIdMissing0000001').set(ADMIN),
      fields,
    );
    expect(missing.status).toBe(404);
  });
});
