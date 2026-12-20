/**
 * Turf owner's own profile and turfs (src/modules/owners/owner-portal.*): view / edit with
 * validation and ownership (another owner's turf reads as 404), edits that never touch
 * bookings, hours that can't be narrowed past an upcoming booking, and the turf list's
 * "today" counts read from Turfs.timeSlots (online + offline bookings).
 */
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => {
  const db = { turfs: new Map(), owners: new Map(), turfUpdates: [], ownerUpdates: [] };
  const fakeAuth = {
    async verifyIdToken(token) {
      const match = /^test:(admin|owner|user):(.+)$/.exec(token);
      if (!match) throw Object.assign(new Error('bad'), { code: 'auth/argument-error' });
      return {
        uid: match[2],
        ...(match[1] === 'admin' && { admin: true }),
        ...(match[1] === 'owner' && { role: 'owner' }),
      };
    },
    async updateUser() {},
  };
  return { db, fakeAuth };
});

vi.mock('#src/infrastructure/firebase.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getAdminAuth: () => state.fakeAuth,
  getDb: () => ({ runTransaction: (work) => work({}) }),
}));
vi.mock('#src/infrastructure/storage.js', () => ({
  uploadFile: async () => ({ url: 'https://storage.example/x.jpg', path: 'x.jpg' }),
  deleteFile: async () => {},
}));
vi.mock('#src/modules/owners/owners.repository.js', () => ({
  ownersRepository: {
    findById: async (uid) =>
      state.db.owners.has(uid) ? { id: uid, ...state.db.owners.get(uid) } : null,
    update: async (uid, patch) => {
      const { validateWrite } = await import('#src/core/db/write-validation.js');
      const { ownerUpdateSchema } = await import('#src/modules/owners/owner.model.js');
      validateWrite(ownerUpdateSchema, patch, 'owner update');
      state.db.ownerUpdates.push(patch);
      const { updatedAt: _ignored, ...rest } = patch;
      state.db.owners.set(uid, { ...state.db.owners.get(uid), ...rest });
    },
  },
}));
vi.mock('#src/modules/turfs/turfs.repository.js', async () => {
  const { normalizeTurf, turfUpdateSchema } = await import('#src/modules/turfs/turf.model.js');
  const { validateWrite } = await import('#src/core/db/write-validation.js');
  const view = (id) => ({ id, ...normalizeTurf(state.db.turfs.get(id)) });
  return {
    turfsRepository: {
      findById: async (id) => (state.db.turfs.has(id) ? view(id) : null),
      listByOwner: async (ownerId) =>
        [...state.db.turfs.keys()]
          .filter((id) => state.db.turfs.get(id).ownerId === ownerId)
          .map(view),
      update: async (id, patch) => {
        const valid = validateWrite(turfUpdateSchema, patch, 'turf update');
        state.db.turfUpdates.push(valid);
        state.db.turfs.set(id, { ...state.db.turfs.get(id), ...valid });
      },
    },
  };
});
vi.mock('#src/modules/turf-bookings/turf-bookings.repository.js', async () => {
  const { normalizeTurf } = await import('#src/modules/turfs/turf.model.js');
  const turfState = (id) => {
    const data = state.db.turfs.get(id);
    if (!data) return null;
    return { turf: { id, ...normalizeTurf(data) }, slots: [], legacy: data.timeSlots ?? [] };
  };
  return {
    turfBookingsRepository: {
      readTurf: async (id) => turfState(id),
      listTurfs: async ({ ownerId }) =>
        [...state.db.turfs.keys()]
          .filter((id) => !ownerId || state.db.turfs.get(id).ownerId === ownerId)
          .map(turfState),
    },
  };
});

const { createApp } = await import('#src/app.js');
const { toSlotDate } = await import('#src/modules/bookings/booking-date.js');
const { addMinutes, toIst } = await import('#src/modules/coaching/trial-time.js');

const app = createApp();
const TURF = 'testTurfId00000000000001';
const OTHER_TURF = 'testTurfId00000000000002';
const OWNER = 'testOwnerUid000000000001';
const OTHER_OWNER = 'testOwnerUid000000000002';
const auth = (role, uid) => ({ Authorization: `Bearer test:${role}:${uid}` });
const OWNER_AUTH = auth('owner', OWNER);
const ADMIN = auth('admin', 'testAdminUid000000000001');
const USER = auth('user', 'testUserUid0000000000001');

const TODAY = toIst(new Date()).date;
const TOMORROW = toIst(addMinutes(new Date(), 24 * 60)).date;

/** A stored online booking (POST /api/orders) and an offline one, both today / tomorrow. */
function entry(date, timeSlot, extra = {}) {
  const { daySlot, monthSlot } = toSlotDate(date);
  return {
    turfId: TURF,
    timeSlot,
    daySlot,
    monthSlot,
    userUid: 'testUserUid0000000000001',
    status: 'confirmed',
    price: 1000,
    commission: 50,
    payout: 950,
    transactionId: `pay_${timeSlot}_${date}`,
    orderId: `order_${timeSlot}_${date}`,
    bookingDate: new Date().toISOString(),
    source: 'app',
    ...extra,
  };
}

beforeEach(() => {
  state.db.turfs.clear();
  state.db.owners.clear();
  state.db.turfUpdates.length = 0;
  state.db.ownerUpdates.length = 0;
  state.db.turfs.set(TURF, {
    name: 'Balaji Turf',
    address: 'Baner, Pune',
    price: 1200,
    active: true,
    ownerId: OWNER,
    amenities: ['Parking'],
    timeSlots: [],
  });
  state.db.turfs.set(OTHER_TURF, { name: 'Other', address: 'X', price: 900, ownerId: OTHER_OWNER });
  state.db.owners.set(OWNER, {
    name: 'Ravi Owner',
    email: 'ravi@example.com',
    mobile: '9876543210',
    city: 'Pune',
    createdBy: 'admin',
  });
});

describe('owner profile', () => {
  it('shows the profile with the owner’s turfs; players are refused', async () => {
    const res = await request(app).get('/api/partners/me/profile').set(OWNER_AUTH);
    expect(res.status).toBe(200);
    expect(res.body.data.profile).toMatchObject({
      uid: OWNER,
      name: 'Ravi Owner',
      email: 'ravi@example.com',
      mobile: '9876543210',
      city: 'Pune',
      turfs: { total: 1, active: 1, items: [{ id: TURF, name: 'Balaji Turf', active: true }] },
    });
    expect((await request(app).get('/api/owners/me/profile').set(OWNER_AUTH)).status).toBe(200);
    expect((await request(app).get('/api/partners/me/profile').set(USER)).status).toBe(403);
  });

  it('edits allowed fields only, normalises the mobile and clears with null', async () => {
    const res = await request(app)
      .patch('/api/partners/me/profile')
      .set(OWNER_AUTH)
      .send({ name: 'Ravi K', mobile: '+91 98765 00000', city: '', pincode: '411045' });
    expect(res.status).toBe(200);
    expect(res.body.data.profile).toMatchObject({
      name: 'Ravi K',
      mobile: '9876500000',
      phone: '+919876500000',
      city: null,
      pincode: '411045',
    });

    const email = await request(app)
      .patch('/api/partners/me/profile')
      .set(OWNER_AUTH)
      .send({ email: 'new@example.com' });
    expect(email.status).toBe(400);
    const bad = await request(app)
      .patch('/api/partners/me/profile')
      .set(OWNER_AUTH)
      .send({ pincode: '12' });
    expect(bad.status).toBe(400);
    expect(bad.body.error.message).toBe('Pincode must be 6 digits');
    expect(
      (await request(app).patch('/api/partners/me/profile').set(OWNER_AUTH).send({})).status,
    ).toBe(400);
  });

  it('answers 404 for an admin (or owner) without an owners document', async () => {
    expect((await request(app).get('/api/partners/me/profile').set(ADMIN)).status).toBe(404);
  });
});

describe('owner turfs', () => {
  it('lists turfs with today’s online and offline bookings from Turfs.timeSlots', async () => {
    state.db.turfs.get(TURF).timeSlots = [
      entry(TODAY, '9 PM - 10 PM'),
      entry(TODAY, '10 PM - 11 PM', {
        status: 'booked_offline',
        orderId: undefined,
        offlineBookingId: 'off_1',
        transactionId: 'offline_off_1',
        commission: 0,
        paymentStatus: 'paid',
      }),
      entry(TOMORROW, '6 PM - 7 PM'),
    ];
    const res = await request(app).get('/api/partners/me/turfs').set(OWNER_AUTH);
    expect(res.status).toBe(200);
    const [turf] = res.body.data.turfs;
    expect(turf.id).toBe(TURF);
    expect(turf.today).toMatchObject({ date: TODAY, bookings: 2, online: 1, offline: 1 });
    expect(turf.upcoming.bookings).toBeGreaterThanOrEqual(2);
  });

  it('shows one turf; another owner’s turf is 404, admins see any', async () => {
    const res = await request(app).get(`/api/partners/me/turfs/${TURF}`).set(OWNER_AUTH);
    expect(res.status).toBe(200);
    expect(res.body.data.turf).toMatchObject({
      id: TURF,
      name: 'Balaji Turf',
      price: 1200,
      amenities: ['Parking'],
      hours: { openHour: null, closeHour: null, effective: { source: 'default' } },
    });
    expect(
      (await request(app).get(`/api/partners/me/turfs/${OTHER_TURF}`).set(OWNER_AUTH)).status,
    ).toBe(404);
    expect((await request(app).get(`/api/partners/me/turfs/${OTHER_TURF}`).set(ADMIN)).status).toBe(
      200,
    );
  });

  it('edits price, amenities, hours and status without touching bookings', async () => {
    state.db.turfs.get(TURF).timeSlots = [entry(TOMORROW, '6 PM - 7 PM')];
    const before = structuredClone(state.db.turfs.get(TURF).timeSlots);
    const res = await request(app)
      .patch(`/api/partners/me/turfs/${TURF}`)
      .set(OWNER_AUTH)
      .send({
        price: 1500,
        amenities: ['Parking', 'Floodlights'],
        openHour: 6,
        closeHour: 23,
        active: false,
      });
    expect(res.status).toBe(200);
    expect(res.body.data.turf).toMatchObject({
      price: 1500,
      active: false,
      amenities: ['Parking', 'Floodlights'],
      hours: { openHour: 6, closeHour: 23, effective: { open: 6, close: 23, source: 'turf' } },
    });
    expect(res.body.data.notes.join(' ')).toMatch(/new bookings/);
    expect(res.body.data.notes.join(' ')).toMatch(/1 upcoming booking/);
    // Only listing fields were written (never timeSlots / bookingSlots / ownerId).
    expect(Object.keys(state.db.turfUpdates[0]).sort()).toEqual(
      ['active', 'amenities', 'closeHour', 'openHour', 'price', 'updatedBy'].sort(),
    );
    expect(state.db.turfs.get(TURF).timeSlots).toEqual(before);
  });

  it('refuses hours that would leave an upcoming booking outside (409) and bad input (400)', async () => {
    state.db.turfs.get(TURF).timeSlots = [entry(TOMORROW, '6 AM - 7 AM')];
    const res = await request(app)
      .patch(`/api/partners/me/turfs/${TURF}`)
      .set(OWNER_AUTH)
      .send({ openHour: 8, closeHour: 22 });
    expect(res.status).toBe(409);
    expect(res.body.error.details.bookingsOutsideHours).toEqual([
      { date: TOMORROW, timeSlot: '6 AM - 7 AM', status: 'confirmed' },
    ]);
    expect(state.db.turfUpdates).toEqual([]);

    const order = await request(app)
      .patch(`/api/partners/me/turfs/${TURF}`)
      .set(OWNER_AUTH)
      .send({ openHour: 10, closeHour: 9 });
    expect(order.status).toBe(400);
    const owner = await request(app)
      .patch(`/api/partners/me/turfs/${TURF}`)
      .set(OWNER_AUTH)
      .send({ ownerId: OTHER_OWNER });
    expect(owner.status).toBe(400); // ownerId, rating, isTopTurf: admin only
    const other = await request(app)
      .patch(`/api/partners/me/turfs/${OTHER_TURF}`)
      .set(OWNER_AUTH)
      .send({ price: 100 });
    expect(other.status).toBe(404);
  });
});

describe('image clean-up safety', () => {
  it('only deletes turf images we uploaded, never a URL that just mentions the bucket', async () => {
    const { config } = await import('#src/config/index.js');
    const { isOwnTurfImage } = await import('#src/modules/owners/owner-turfs.service.js');
    const bucket = config.firebase.storageBucket;
    if (!bucket) return; // no bucket configured in this environment: nothing is ever deleted
    expect(
      isOwnTurfImage(`https://storage.googleapis.com/${bucket}/Turf/Balaji/1_a.jpg?X-Goog=1`),
    ).toBe(true);
    expect(isOwnTurfImage(`https://evil.example/${bucket}/coaches/photos/x.jpg`)).toBe(false);
    expect(isOwnTurfImage(`https://storage.googleapis.com/${bucket}/coaches/photos/x.jpg`)).toBe(
      false,
    );
    expect(isOwnTurfImage(`https://storage.googleapis.com/${bucket}/Turf/../coaches/x.jpg`)).toBe(
      false,
    );
    expect(isOwnTurfImage('https://my-bucket.s3.amazonaws.com/turf.jpg')).toBe(false);
  });
});
