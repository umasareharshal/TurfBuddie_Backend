/**
 * Turf owner / admin operations on the hourly grid (src/modules/turf-ops): day schedule,
 * disable / enable hours, offline bookings, and the bookings + revenue ledger. Repositories are
 * in memory; the stored entries have the shapes the real writers use.
 */
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => {
  const db = { turfs: new Map(), slots: new Map(), users: new Map() };
  const notified = []; // [kind, payload] from role-notifications.js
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
  };
  return { db, fakeAuth, notified };
});

vi.mock('#src/infrastructure/firebase.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getAdminAuth: () => state.fakeAuth,
  getDb: () => ({ runTransaction: (work) => work({}) }),
}));
vi.mock('#src/modules/notifications/role-notifications.js', () => ({
  roleNotifications: {
    offlineBookingCreated: async (x) => state.notified.push(['offline', x]),
    slotsChanged: async (action, x) => state.notified.push([action, x]),
  },
}));
vi.mock('#src/modules/owners/owners.repository.js', () => ({
  ownersRepository: { findById: async () => null },
}));
vi.mock('#src/modules/turfs/turfs.repository.js', () => {
  const view = (id) => ({ id, ...state.db.turfs.get(id) });
  return {
    turfsRepository: {
      findById: async (id) => (state.db.turfs.has(id) ? view(id) : null),
      list: async () => [...state.db.turfs.keys()].map(view),
      listByOwner: async (ownerId) =>
        [...state.db.turfs.keys()]
          .filter((id) => state.db.turfs.get(id).ownerId === ownerId)
          .map(view),
    },
  };
});
vi.mock('#src/modules/users/users.repository.js', () => ({
  usersRepository: {
    findById: async (uid) => state.db.users.get(uid) ?? null,
    findByPhone: async (phone) =>
      [...state.db.users.values()].find((u) => u.phone === phone) ?? null,
  },
}));
vi.mock('#src/modules/bookings/bookings.repository.js', async () => {
  const { normalizeBooking, bookingWriteSchema } =
    await import('#src/modules/bookings/booking.model.js');
  const { validateWrite } = await import('#src/core/db/write-validation.js');
  const { NotFoundError } = await import('#src/core/errors/index.js');
  const stored = (turfId) => {
    if (!state.db.turfs.has(turfId)) throw new NotFoundError('Turf not found');
    return state.db.slots.get(turfId) ?? [];
  };
  return {
    bookingsRepository: {
      listByTurf: async (turfId) => stored(turfId).map((raw) => normalizeBooking(raw, turfId)),
      listAll: async ({ turfIds = null } = {}) =>
        [...state.db.slots]
          .filter(([turfId]) => !turfIds || turfIds.includes(turfId))
          .flatMap(([turfId, list]) =>
            list.map((raw) =>
              Object.assign(normalizeBooking(raw, turfId), {
                turfName: state.db.turfs.get(turfId).name,
              }),
            ),
          ),
      append: async (turfId, list) => {
        const valid = list.map((b) => validateWrite(bookingWriteSchema, b, 'booking'));
        state.db.slots.set(turfId, [...stored(turfId), ...valid]);
      },
      replace: async (turfId, change) => {
        const next = change(stored(turfId).slice());
        state.db.slots.set(turfId, next);
        return next.map((raw) => normalizeBooking(raw, turfId));
      },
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
const PLAYER = 'testUserUid0000000000001';
const auth = (role, uid) => ({ Authorization: `Bearer test:${role}:${uid}` });
const OWNER_AUTH = auth('owner', OWNER);
const OTHER_AUTH = auth('owner', OTHER_OWNER);
const ADMIN = auth('admin', 'testAdminUid000000000001');
const USER = auth('user', PLAYER);

const DAY = toIst(addMinutes(new Date(), 24 * 60)).date; // tomorrow in India
const NEXT = toIst(addMinutes(new Date(), 2 * 24 * 60)).date;
const { daySlot, monthSlot } = toSlotDate(DAY);
const tomorrowIso = `${DAY}T00:00:00.000Z`;

const base = `/api/partners/me/turfs/${TURF}`;
const schedule = (as = OWNER_AUTH, date = DAY, path = base) =>
  request(app).get(`${path}/schedule`).query({ date }).set(as);
const disable = (timeSlots, as = OWNER_AUTH, extra = {}, path = base) =>
  request(app)
    .post(`${path}/schedule/disable`)
    .set(as)
    .send({ date: DAY, timeSlots, ...extra });
const enable = (timeSlots, as = OWNER_AUTH, path = base) =>
  request(app).post(`${path}/schedule/enable`).set(as).send({ date: DAY, timeSlots });
const offline = (body, as = OWNER_AUTH, path = base) =>
  request(app)
    .post(`${path}/offline-bookings`)
    .set(as)
    .send({
      date: DAY,
      timeSlots: ['6 PM - 7 PM'],
      customer: { type: 'guest', name: 'Walk In', phone: '9876543210' },
      payment: { status: 'paid', method: 'upi' },
      ...body,
    });
const ledger = (query = {}, as = OWNER_AUTH) =>
  request(app).get('/api/partners/me/bookings').query(query).set(as);
const hour = (res, label) => res.body.data.slots.find((s) => s.timeSlot === label);
const entries = (turfId = TURF) => state.db.slots.get(turfId) ?? [];

/** The two entries POST /api/orders writes for a paid two-hour order (order-lifecycle.js). */
function paidOnlineOrder(turfId = TURF, status = 'confirmed') {
  return ['8 PM - 9 PM', '9 PM - 10 PM'].map((timeSlot) => ({
    turfId,
    timeSlot,
    daySlot,
    monthSlot,
    userUid: PLAYER,
    status,
    paid: 'Not Paid to Owner',
    price: 1000,
    commission: 50,
    payout: 950,
    transactionId: 'pay_ONLINE1',
    orderId: 'order_online_1',
    paymentMode: 'FULL',
    userDetails: { name: 'Online Player', phone: '+919000000001', email: 'o@example.com' },
    bookingDate: new Date().toISOString(),
    source: 'app',
  }));
}

/** A checkout still being paid (pending hold that has not expired). */
const pendingHold = (timeSlot, minutes = 20) => ({
  turfId: TURF,
  timeSlot,
  daySlot,
  monthSlot,
  userUid: PLAYER,
  status: 'pending',
  price: 1000,
  orderId: 'order_pending_1',
  holdExpiresAt: new Date(Date.now() + minutes * 60_000).toISOString(),
  bookingDate: new Date().toISOString(),
  source: 'app',
});

beforeEach(() => {
  state.notified.length = 0;
  state.db.turfs.clear();
  state.db.slots.clear();
  state.db.users.clear();
  state.db.turfs.set(TURF, { name: 'Balaji Turf', price: 1200, active: true, ownerId: OWNER });
  state.db.turfs.set(OTHER_TURF, {
    name: 'Other Turf',
    price: 900,
    active: true,
    ownerId: OTHER_OWNER,
  });
  state.db.users.set(PLAYER, {
    id: PLAYER,
    name: 'Registered Player',
    phone: '+919000000001',
    email: 'r@example.com',
  });
});

describe('day schedule', () => {
  it('shows each hour available, booked (online / offline), held or disabled', async () => {
    state.db.slots.set(TURF, [
      ...paidOnlineOrder(),
      pendingHold('7 AM - 8 AM'),
      pendingHold('8 AM - 9 AM', -5), // expired: free again
    ]);
    expect((await offline({ timeSlots: ['6 PM - 7 PM'] })).status).toBe(201);
    expect((await disable(['10 AM - 11 AM'], OWNER_AUTH, { reason: 'Maintenance' })).status).toBe(
      200,
    );

    const res = await schedule();
    expect(res.status).toBe(200);
    expect(res.body.data.turf).toMatchObject({ id: TURF, name: 'Balaji Turf', price: 1200 });
    expect(hour(res, '8 PM - 9 PM')).toMatchObject({
      status: 'booked',
      canBook: false,
      canEnable: false,
      booking: {
        source: 'online',
        customerName: 'Online Player',
        paymentStatus: 'paid',
        reference: 'order_online_1',
      },
    });
    expect(hour(res, '6 PM - 7 PM')).toMatchObject({
      status: 'booked',
      booking: {
        source: 'offline',
        customerName: 'Walk In',
        paymentStatus: 'paid',
        paymentMethod: 'upi',
      },
    });
    expect(hour(res, '7 AM - 8 AM')).toMatchObject({
      status: 'held',
      canBook: false,
      booking: { paymentStatus: 'awaiting_payment' },
    });
    expect(hour(res, '8 AM - 9 AM')).toMatchObject({ status: 'available', canBook: true });
    expect(hour(res, '10 AM - 11 AM')).toMatchObject({
      status: 'disabled',
      canBook: false,
      canEnable: true,
      block: { reason: 'Maintenance', by: 'owner' },
    });
    expect(res.body.data.counts).toMatchObject({ booked: 3, held: 1, disabled: 1 });
  });

  it("ignores last year's entry for the same day and month", async () => {
    const lastYear = new Date(Date.parse(tomorrowIso) - 370 * 24 * 3600 * 1000).toISOString();
    state.db.slots.set(TURF, [{ ...paidOnlineOrder()[0], bookingDate: lastYear }]);
    expect(hour(await schedule(), '8 PM - 9 PM').status).toBe('available');
  });

  it('keeps owners to their own turfs; admins reach any turf', async () => {
    expect((await schedule(OTHER_AUTH)).status).toBe(404);
    expect((await schedule(USER)).status).toBe(403);
    expect((await schedule(ADMIN)).status).toBe(200);
    expect((await schedule(ADMIN, DAY, `/api/admin/turfs/${OTHER_TURF}`)).status).toBe(200);
    expect((await schedule(OWNER_AUTH, DAY, `/api/admin/turfs/${TURF}`)).status).toBe(403);
    expect((await schedule(OWNER_AUTH, DAY, `/api/owners/me/turfs/${TURF}`)).status).toBe(200);
  });
});

describe('disable and enable hours', () => {
  it('disables free hours, never booked or held ones, and enables only manual blocks', async () => {
    state.db.slots.set(TURF, [...paidOnlineOrder(), pendingHold('7 AM - 8 AM')]);

    const booked = await disable(['9 AM - 10 AM', '8 PM - 9 PM']);
    expect(booked.status).toBe(409);
    expect(booked.body.error.details.unavailableSlots).toEqual([
      { timeSlot: '8 PM - 9 PM', status: 'booked' },
    ]);
    expect((await disable(['7am-8am'])).status).toBe(409); // held by a checkout
    expect(entries().filter((e) => e.status === 'blocked')).toHaveLength(0); // nothing written

    const ok = await disable(['9am-10am', '9 AM - 10 AM', '11 AM']);
    expect(ok.status).toBe(200);
    expect(ok.body.data).toEqual({
      date: DAY,
      disabled: ['9 AM - 10 AM', '11 AM - 12 PM'],
      alreadyDisabled: [],
    });
    expect((await disable(['9 AM - 10 AM'])).body.data).toMatchObject({
      disabled: [],
      alreadyDisabled: ['9 AM - 10 AM'],
    });
    expect(entries().find((e) => e.timeSlot === '9 AM - 10 AM')).toMatchObject({
      status: 'blocked',
      source: 'manual_block',
      blockedBy: 'owner',
      blockedByUid: OWNER,
    });
    expect(entries().find((e) => e.timeSlot === '9 AM - 10 AM')).not.toHaveProperty(
      'holdExpiresAt',
    );

    // Re-opening a booked hour is refused; the block is removed, the bookings stay.
    expect((await enable(['8 PM - 9 PM'])).status).toBe(409);
    const opened = await enable(['9 AM - 10 AM', '1 PM - 2 PM']);
    expect(opened.body.data).toEqual({
      date: DAY,
      enabled: ['9 AM - 10 AM'],
      alreadyOpen: ['1 PM - 2 PM'],
    });
    expect(hour(await schedule(), '9 AM - 10 AM').status).toBe('available');
    expect(entries().filter((e) => e.status === 'confirmed')).toHaveLength(2);
  });

  it('an admin disables for the owner; a disabled hour cannot be booked offline', async () => {
    const res = await disable(
      ['5 PM - 6 PM'],
      ADMIN,
      { reason: 'Owner asked' },
      `/api/admin/turfs/${TURF}`,
    );
    expect(res.status).toBe(200);
    expect(entries()[0]).toMatchObject({
      blockedBy: 'admin',
      blockedVia: 'admin_panel',
      blockReason: 'Owner asked',
    });
    const blocked = await offline({ timeSlots: ['5 PM - 6 PM'] });
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.details.unavailableSlots).toEqual([
      { timeSlot: '5 PM - 6 PM', status: 'disabled' },
    ]);
  });

  it('refuses bad labels, past dates and dates too far ahead', async () => {
    expect((await disable(['9 AM - 11 AM'])).status).toBe(400);
    const past = toIst(addMinutes(new Date(), -2 * 24 * 60)).date;
    expect(
      (
        await request(app)
          .post(`${base}/schedule/disable`)
          .set(OWNER_AUTH)
          .send({ date: past, timeSlots: ['9 AM - 10 AM'] })
      ).status,
    ).toBe(400);
    const far = toIst(addMinutes(new Date(), 400 * 24 * 60)).date;
    expect(
      (
        await request(app)
          .post(`${base}/schedule/disable`)
          .set(OWNER_AUTH)
          .send({ date: far, timeSlots: ['9 AM - 10 AM'] })
      ).status,
    ).toBe(400);
  });
});

describe('offline bookings', () => {
  it('books a walk-in guest, takes the hours at once and refuses a double booking', async () => {
    const res = await offline({
      timeSlots: ['7 PM - 8 PM', '6 PM - 7 PM'],
      payment: { status: 'paid', method: 'cash', amount: 2000 },
      notes: 'Phone call',
    });
    expect(res.status).toBe(201);
    expect(res.body.data.booking).toMatchObject({
      turfId: TURF,
      date: DAY,
      timeSlots: ['6 PM - 7 PM', '7 PM - 8 PM'],
      source: 'offline',
      status: 'booked_offline',
      customer: { type: 'guest', name: 'Walk In', phone: '+919876543210' },
      payment: { status: 'paid', method: 'cash', amount: 2000, collectedBy: 'owner' },
      bookedBy: 'owner',
    });
    expect(entries()).toHaveLength(2);
    expect(entries().map((e) => e.price)).toEqual([1000, 1000]);
    expect(entries()[0]).toMatchObject({
      status: 'booked_offline',
      paymentStatus: 'paid',
      paid: 'Collected by Owner',
      source: 'offline',
      userUid: 'offline',
    });

    const again = await offline({ timeSlots: ['7 PM - 8 PM'] });
    expect(again.status).toBe(409);
    expect(entries()).toHaveLength(2);
  });

  it('books a registered user (it shows in their bookings) to pay at the venue', async () => {
    const res = await offline({
      customer: { type: 'registered', userUid: PLAYER },
      payment: { status: 'pay_at_venue' },
      timeSlots: ['9 AM - 10 AM', '10 AM - 11 AM', '11 AM - 12 PM'],
    });
    expect(res.status).toBe(201);
    expect(res.body.data.booking).toMatchObject({
      customer: { type: 'registered', userUid: PLAYER, name: 'Registered Player' },
      payment: { status: 'due', method: null, amount: 3600 }, // 3 x the turf's 1200
    });
    expect(entries().every((e) => e.userUid === PLAYER && e.paymentStatus === 'pay_at_venue')).toBe(
      true,
    );
    expect(
      (
        await offline({
          customer: { type: 'registered', userUid: 'nobody' },
          timeSlots: ['1 PM - 2 PM'],
        })
      ).status,
    ).toBe(404);
  });

  it('splits an uneven amount so the slots add up exactly', async () => {
    await offline({
      timeSlots: ['1 PM - 2 PM', '2 PM - 3 PM', '3 PM - 4 PM'],
      payment: { status: 'paid', method: 'card', amount: 1000 },
    });
    expect(entries().map((e) => e.price)).toEqual([333.33, 333.33, 333.34]);
  });

  it("refuses a held hour, a bad phone and another owner's turf; an admin books for the owner", async () => {
    state.db.slots.set(TURF, [pendingHold('6 PM - 7 PM')]);
    expect((await offline({})).status).toBe(409);
    expect(
      (
        await offline({
          timeSlots: ['1 PM - 2 PM'],
          customer: { type: 'guest', name: 'X', phone: '12345' },
        })
      ).status,
    ).toBe(400);
    expect((await offline({ timeSlots: ['1 PM - 2 PM'] }, OTHER_AUTH)).status).toBe(404);
    const byAdmin = await offline(
      { timeSlots: ['1 PM - 2 PM'] },
      ADMIN,
      `/api/admin/turfs/${TURF}`,
    );
    expect(byAdmin.status).toBe(201);
    expect(byAdmin.body.data.booking).toMatchObject({
      bookedBy: 'admin',
      payment: { collectedBy: 'admin' },
    });
    expect(entries().at(-1)).toMatchObject({ paid: 'Not Paid to Owner', bookedByRole: 'admin' });
  });
});

describe('bookings and revenue', () => {
  beforeEach(async () => {
    state.db.slots.set(TURF, [
      ...paidOnlineOrder(),
      pendingHold('7 AM - 8 AM'), // unpaid: not a booking
      {
        ...paidOnlineOrder()[0],
        timeSlot: '5 AM - 6 AM',
        orderId: 'order_cancelled',
        transactionId: 'pay_X',
        status: 'cancelled',
      },
      // A two-hour slot booking mirrored per hour: its price is counted once.
      ...['6 AM - 7 AM', '7 AM - 8 AM'].map((timeSlot) => ({
        turfId: TURF,
        timeSlot,
        daySlot,
        monthSlot,
        status: 'confirmed',
        source: 'turf_booking',
        turfBookingId: 'tb_1',
        price: 1500,
        commission: 75,
        payout: 1425,
        customerName: 'Slot Player',
        bookingDate: tomorrowIso,
      })),
    ]);
    state.db.slots.set(OTHER_TURF, paidOnlineOrder(OTHER_TURF));
    await offline({
      timeSlots: ['6 PM - 7 PM'],
      payment: { status: 'paid', method: 'cash', amount: 1200 },
    });
    await offline({ timeSlots: ['1 PM - 2 PM'], payment: { status: 'pay_at_venue', amount: 800 } });
  });

  it('the owner sees online and offline bookings of their turfs with earnings', async () => {
    const res = await ledger();
    expect(res.status).toBe(200);
    const { summary, bookings, page } = res.body.data;
    expect(page.total).toBe(5); // online order, slot booking, 2 offline, cancelled
    expect(summary).toMatchObject({
      bookings: 4,
      slotsBooked: 6,
      cancelled: 1,
      turfsBooked: 1,
      revenue: {
        total: 5500, // 2000 online + 1500 slot booking + 1200 + 800
        online: 3500,
        offline: 2000,
        collected: 4700,
        due: 800,
        platformCommission: 175, // 100 + 75
        netOnline: 3325, // 3500 - 175
        ownerEarnings: 5325, // 3325 + 2000 offline
      },
    });
    const online = bookings.find((b) => b.id === 'order_online_1');
    expect(online).toMatchObject({
      turfName: 'Balaji Turf',
      date: DAY,
      timeSlots: ['8 PM - 9 PM', '9 PM - 10 PM'],
      slotCount: 2,
      source: 'online',
      status: 'confirmed',
      customer: { name: 'Online Player', userUid: PLAYER, type: 'registered' },
      payment: {
        status: 'paid',
        method: 'online',
        amount: 2000,
        platformCommission: 100,
        ownerEarning: 1900,
      },
    });
    expect(bookings.find((b) => b.id === 'tb_1')).toMatchObject({
      slotCount: 2,
      payment: { amount: 1500 },
    });
    expect(bookings.some((b) => b.turfId === OTHER_TURF)).toBe(false);
  });

  it('filters by source, payment status, status and date range', async () => {
    expect((await ledger({ source: 'offline' })).body.data.summary.revenue).toMatchObject({
      total: 2000,
      online: 0,
    });
    expect((await ledger({ paymentStatus: 'due' })).body.data.bookings).toHaveLength(1);
    expect((await ledger({ status: 'cancelled' })).body.data.bookings).toHaveLength(1);
    expect((await ledger({ from: NEXT })).body.data.bookings).toHaveLength(0);
    expect((await ledger({ from: DAY, to: DAY })).body.data.summary.bookings).toBe(4);
    expect((await ledger({ turfId: OTHER_TURF })).status).toBe(404);
    expect((await ledger({ from: NEXT, to: DAY })).status).toBe(400);
  });

  it('the admin sees every turf, per turf and per owner', async () => {
    const all = await request(app).get('/api/admin/bookings').set(ADMIN);
    expect(all.status).toBe(200);
    expect(all.body.data.summary).toMatchObject({
      bookings: 5,
      turfsBooked: 2,
      revenue: { total: 7500 },
    });
    expect(all.body.data.summary.byTurf.map((t) => [t.turfId, t.revenue.total])).toEqual([
      [TURF, 5500],
      [OTHER_TURF, 2000],
    ]);
    const one = await request(app)
      .get('/api/admin/bookings')
      .query({ ownerId: OTHER_OWNER })
      .set(ADMIN);
    expect(one.body.data.summary.bookings).toBe(1);
    expect((await request(app).get('/api/admin/bookings').set(OWNER_AUTH)).status).toBe(403);
    const paged = await request(app)
      .get('/api/admin/bookings')
      .query({ limit: 2, offset: 1 })
      .set(ADMIN);
    expect(paged.body.data.bookings).toHaveLength(2);
    expect(paged.body.data.page).toEqual({ offset: 1, limit: 2, total: 6 });
  });
});

describe('commission applies to online app payments only', () => {
  it('takes 5% of the online ₹16,225 and none of the offline ₹1,000', async () => {
    state.db.slots.set(TURF, [
      // Online app order: ₹16,225 with 5% commission (₹811.25).
      { ...paidOnlineOrder()[0], price: 16225, commission: 811.25, payout: 15413.75 },
      // An old offline entry that wrongly stored a commission: it must count as 0.
      {
        turfId: TURF,
        timeSlot: '6 AM - 7 AM',
        daySlot,
        monthSlot,
        status: 'booked_offline',
        source: 'offline',
        offlineBookingId: 'off_legacy',
        transactionId: 'offline_off_legacy',
        price: 1000,
        commission: 50,
        paymentStatus: 'paid',
        paymentMethod: 'cash',
        customerName: 'Walk-in',
        bookingDate: tomorrowIso,
      },
    ]);
    const { summary, bookings } = (await ledger()).body.data;
    const revenue = {
      total: 17225,
      online: 16225,
      offline: 1000,
      collected: 17225,
      due: 0,
      platformCommission: 811.25, // 5% of 16,225 only
      netOnline: 15413.75, // 16,225 - 811.25
      ownerEarnings: 16413.75, // 15,413.75 + 1,000
    };
    expect(summary.revenue).toEqual(revenue);
    expect(summary.byTurf).toHaveLength(1);
    expect(summary.byTurf[0].revenue).toEqual(revenue);
    expect(bookings.find((b) => b.id === 'off_legacy').payment).toMatchObject({
      amount: 1000,
      platformCommission: 0,
      ownerEarning: 1000,
    });
    // Summing the bookings (the app's fallback) gives the same figures.
    const live = bookings.filter((b) => b.payment.status !== 'cancelled');
    const total = (pick) => live.reduce((s, b) => s + pick(b), 0);
    expect(total((b) => b.payment.platformCommission)).toBe(811.25);
    expect(total((b) => b.payment.ownerEarning)).toBe(16413.75);
  });
});

describe('customer lookup', () => {
  it('finds a registered user by exact mobile number; owners do not get the email', async () => {
    const own = await request(app)
      .get('/api/partners/me/customers/lookup')
      .query({ phone: '9000000001' })
      .set(OWNER_AUTH);
    expect(own.body.data.customer).toEqual({
      userUid: PLAYER,
      name: 'Registered Player',
      phone: '+919000000001',
      email: null,
    });
    const admin = await request(app)
      .get('/api/admin/turfs/customers/lookup')
      .query({ phone: '9000000001' })
      .set(ADMIN);
    expect(admin.body.data.customer.email).toBe('r@example.com');
    const none = await request(app)
      .get('/api/partners/me/customers/lookup')
      .query({ phone: '9111111111' })
      .set(OWNER_AUTH);
    expect(none.body.data.customer).toBeNull();
  });
});

describe('notifications', () => {
  it('owner actions notify the admins side, admin actions the owner (with who did it)', async () => {
    expect((await disable(['10 AM - 11 AM'], OWNER_AUTH, { reason: 'Rain' })).status).toBe(200);
    expect((await enable(['10 AM - 11 AM'], ADMIN, `/api/admin/turfs/${TURF}`)).status).toBe(200);
    const registered = await offline({ customer: { type: 'registered', userUid: PLAYER } });
    expect(registered.status).toBe(201);

    expect(state.notified).toEqual([
      [
        'disabled',
        expect.objectContaining({
          turfId: TURF,
          ownerId: OWNER,
          actorRole: 'owner',
          actorUid: OWNER,
          date: DAY,
          timeSlots: ['10 AM - 11 AM'],
          reason: 'Rain',
        }),
      ],
      ['enabled', expect.objectContaining({ actorRole: 'admin', timeSlots: ['10 AM - 11 AM'] })],
      [
        'offline',
        expect.objectContaining({
          bookingId: registered.body.data.booking.id,
          customerUid: PLAYER,
          paymentStatus: 'paid',
          amount: 1200,
          actorRole: 'owner',
          timeSlots: ['6 PM - 7 PM'],
        }),
      ],
    ]);
  });

  it('an enable that opens nothing passes an empty list (role-notifications then pushes nothing)', async () => {
    expect((await enable(['11 AM - 12 PM'])).status).toBe(200);
    expect(state.notified).toEqual([['enabled', expect.objectContaining({ timeSlots: [] })]]);
  });
});
