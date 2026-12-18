/**
 * Turf slot bookings (Partner App slots), offline: the owner's slots under the turf lock,
 * availability, booking free and paid slots, Razorpay's webhook / status read / cancel through
 * the payments platform, automatic refunds, cancelling a slot date, outcomes and the jobs.
 * Repositories are in memory and Razorpay is a fake client behind the real gateway code.
 */
import { createHmac } from 'node:crypto';

import request from 'supertest';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { createFakeRazorpayClient } from './fixtures/fake-razorpay-client.js';

const state = vi.hoisted(() => {
  process.env.RAZORPAY_KEY_SECRET = 'unit-key-secret';
  const db = { turfs: new Map(), bookings: new Map() };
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
  return { db, fakeAuth, notified: [], seq: 0 };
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
vi.mock('#src/modules/owners/owners.repository.js', () => ({
  ownersRepository: { findById: async () => null },
}));
vi.mock('#src/modules/users/users.repository.js', () => ({
  usersRepository: {
    findById: async (uid) => ({ id: uid, name: `Player ${uid.slice(-1)}`, phone: '9000000001' }),
  },
}));
vi.mock('#src/modules/turf-bookings/turf-booking-notifications.js', () => ({
  turfBookingNotifications: {
    confirmed: async (b) => state.notified.push(['confirmed', b.id]),
    cancelled: async (b, note) => state.notified.push(['cancelled', b.id, note]),
  },
}));
vi.mock('#src/modules/turf-bookings/turf-bookings.repository.js', async () => {
  const model = await import('#src/modules/turf-bookings/turf-booking.model.js');
  const { normalizeTurf } = await import('#src/modules/turfs/turf.model.js');
  const { toEntity } = await import('#src/core/db/entity.js');
  const { validateWrite } = await import('#src/core/db/write-validation.js');
  const { bookingWriteSchema } = await import('#src/modules/bookings/booking.model.js');
  const { db } = state;
  const entity = (id) =>
    toEntity(id, structuredClone(db.bookings.get(id)), model.normalizeTurfBooking);
  const all = () => [...db.bookings.keys()].map(entity);
  const byStart = (a, b) => a.start - b.start;
  const turfState = (id) => {
    const t = db.turfs.get(id);
    if (!t) return null;
    return {
      turf: { id, ...normalizeTurf(t) },
      slots: (t.bookingSlots ?? []).map(model.toTurfSlot).filter(Boolean),
      legacy: structuredClone(t.timeSlots ?? []),
    };
  };
  return {
    turfBookingsRepository: {
      findById: async (id) => (db.bookings.has(id) ? entity(id) : null),
      listByTurf: async (turfId) =>
        all()
          .filter((b) => b.turfId === turfId)
          .sort(byStart),
      listByTurfAndDate: async (turfId, date) =>
        all()
          .filter((b) => b.turfId === turfId && b.date === date)
          .sort(byStart),
      listByUser: async (uid) =>
        all()
          .filter((b) => b.userUid === uid)
          .sort(byStart),
      listByStatus: async (status) => all().filter((b) => b.status === status),
      findByIdempotencyKey: async (uid, key) =>
        all().find((b) => b.userUid === uid && b.idempotencyKey === key) ?? null,
      newId: () => `testTurfBooking${String((state.seq += 1)).padStart(3, '0')}`,
      create: async (id, data) => {
        const valid = validateWrite(model.turfBookingWriteSchema, data, 'turf booking');
        db.bookings.set(id, { ...structuredClone(valid), createdAt: new Date() });
      },
      update: async (id, patch) => {
        const valid = validateWrite(model.turfBookingUpdateSchema, patch, 'turf booking update');
        db.bookings.set(id, { ...db.bookings.get(id), ...structuredClone(valid) });
      },
      readLock: async () => {},
      touchLock: () => {},
      readTurf: async (id) => turfState(id),
      listTurfs: async ({ ownerId }) =>
        [...db.turfs.keys()]
          .filter((id) => !ownerId || db.turfs.get(id).ownerId === ownerId)
          .map(turfState),
      saveSlots: async (turfId, slots) => {
        db.turfs.get(turfId).bookingSlots = structuredClone(
          validateWrite(model.turfSlotsWriteSchema, slots, 'turf slots'),
        );
      },
      saveLegacy: async (turfId, raws) => {
        const next = raws.map((raw) =>
          raw?.turfBookingId ? validateWrite(bookingWriteSchema, raw, 'booking') : raw,
        );
        db.turfs.get(turfId).timeSlots = structuredClone(next);
      },
    },
  };
});

const { createApp } = await import('#src/app.js');
const { RazorpayGateway } = await import('#src/modules/payments/gateways/razorpay.gateway.js');
const { registerGateway } = await import('#src/modules/payments/gateways/index.js');
const { resetPaymentEvents } = await import('./fixtures/payment-platform-memory.js');
const { paymentsRepository } = await import('#src/modules/payments/payments.repository.js');
const { turfBookingsService, priceOf } =
  await import('#src/modules/turf-bookings/turf-bookings.service.js');
const { toSlotDate } = await import('#src/modules/bookings/booking-date.js');
const { addMinutes, fromIst, toIst } = await import('#src/modules/coaching/trial-time.js');
const { hourLabels, parseSlotLabel } = await import('#src/modules/turf-bookings/turf-slots.js');

const app = createApp();
const rzp = createFakeRazorpayClient();
const hmac = (secret, body) => createHmac('sha256', secret).update(body).digest('hex');

const TURF = 'testTurfId00000000000001';
const OTHER_TURF = 'testTurfId00000000000002';
const OWNER = 'testOwnerUid000000000001';
const UID = 'testUserUid0000000000001';
const UID2 = 'testUserUid0000000000002';
const auth = (role, uid) => ({ Authorization: `Bearer test:${role}:${uid}` });
const OWNER_AUTH = auth('owner', OWNER);
const OTHER_OWNER = auth('owner', 'testOwnerUid000000000002');
const ADMIN = auth('admin', 'testAdminUid000000000001');
const USER = auth('user', UID);
const USER2 = auth('user', UID2);

/** Tomorrow in India: every slot below runs daily, so any weekday works. */
const DAY = toIst(addMinutes(new Date(), 24 * 60)).date;
const SLOT = { court: 'Pitch A', days: 'daily', start: '18:00', price: 1000 };

const createSlot = (body = SLOT, as = OWNER_AUTH, turfId = TURF) =>
  request(app).post(`/api/partners/me/turfs/${turfId}/slots`).set(as).send(body);
const availability = (date = DAY) =>
  request(app).get(`/api/turfs/${TURF}/availability`).query({ date });
const book = (slotId, as = USER, extra = {}) =>
  request(app)
    .post(`/api/turfs/${TURF}/bookings`)
    .set(as)
    .send({ slotId, date: DAY, ...extra });
const partnerBookings = (query = { date: DAY }, as = OWNER_AUTH) =>
  request(app).get(`/api/partners/me/turfs/${TURF}/bookings`).query(query).set(as);
const cancel = (bookingId, as = USER) =>
  request(app).post(`/api/turf-bookings/${bookingId}/cancel`).set(as);
const paymentStatus = (paymentId, as = USER) =>
  request(app).get(`/api/payments/${paymentId}`).set(as);
let eventSeq = 0;
const captured = (payment) => {
  const body = JSON.stringify({
    event: 'payment.captured',
    payload: { payment: { entity: payment } },
  });
  return request(app)
    .post('/api/payments/webhooks/razorpay')
    .set('Content-Type', 'application/json')
    .set('x-razorpay-signature', hmac('unit-webhook-secret', body))
    .set('x-razorpay-event-id', `evt_turf_${(eventSeq += 1)}`)
    .send(body);
};

const stored = (id) => state.db.bookings.get(id);
const mirrors = (bookingId) =>
  state.db.turfs.get(TURF).timeSlots.filter((e) => e.turfBookingId === bookingId);
const slotId = async (body = SLOT) => (await createSlot(body)).body.data.slot.id;

/** Books a paid slot and pays it (Razorpay captures; the webhook arrives). */
async function bookAndPay(id, as = USER) {
  const res = await book(id, as);
  expect(res.status).toBe(201);
  const paid = rzp.pay(res.body.data.payment.orderId);
  expect((await captured(paid)).status).toBe(200);
  return { booking: res.body.data.booking, payment: res.body.data.payment, paid };
}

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
  state.db.bookings.clear();
  state.db.turfs.clear();
  state.notified.length = 0;
  state.seq = 0;
  rzp.reset();
  resetPaymentEvents();
  const turf = (name, ownerId) => ({
    name,
    address: 'Ring Road',
    active: true,
    ownerId,
    sport: ['Football', 'Cricket'],
    formats: ['5v5', '7v7'],
    timeSlots: [],
    bookingSlots: [],
  });
  state.db.turfs.set(TURF, turf('Test Arena', OWNER));
  state.db.turfs.set(OTHER_TURF, turf('Other Arena', 'testOwnerUid000000000002'));
});

describe('older booking labels', () => {
  it('reads hourly labels and lists the hours a slot touches', () => {
    expect(parseSlotLabel('6 PM - 7 PM')).toEqual({ from: 1080, to: 1140 });
    expect(parseSlotLabel('9 AM')).toEqual({ from: 540, to: 600 });
    expect(parseSlotLabel('11 PM - 12 AM')).toEqual({ from: 1380, to: 1440 });
    expect(parseSlotLabel('evening')).toBeNull();
    expect(hourLabels({ start: '18:30', durationMinutes: 90 })).toEqual([
      '6 PM - 7 PM',
      '7 PM - 8 PM',
    ]);
  });
});

describe('Partner App: slots', () => {
  it('creates slots, refuses an overlap on the same court (409) and allows another court', async () => {
    const res = await createSlot();
    expect(res.status).toBe(201);
    expect(res.body.data.slot).toMatchObject({
      court: 'Pitch A',
      start: '18:00',
      end: '19:00',
      capacity: 1,
      price: 1000,
      active: true,
    });

    const clash = await createSlot({ ...SLOT, start: '18:30' });
    expect(clash.status).toBe(409);
    expect(clash.body.error.message).toMatch(/overlaps the 18:00-19:00 slot on Pitch A/);

    expect((await createSlot({ ...SLOT, court: 'Pitch B', start: '18:30' })).status).toBe(201);
    expect((await createSlot({ ...SLOT, start: '23:30', durationMinutes: 60 })).status).toBe(400);
  });

  it('keeps owners to their own turfs and customers out', async () => {
    expect((await createSlot(SLOT, OTHER_OWNER)).status).toBe(404);
    expect((await createSlot(SLOT, USER)).status).toBe(403);
    expect((await createSlot(SLOT, ADMIN)).status).toBe(201);
    const mine = await request(app).get('/api/partners/me/turfs').set(OWNER_AUTH);
    expect(mine.body.data.turfs.map((t) => t.id)).toEqual([TURF]);
  });

  it('serves the same Partner routes under /api/owners/me', async () => {
    const mine = await request(app).get('/api/owners/me/turfs').set(OWNER_AUTH);
    expect(mine.status).toBe(200);
    expect(mine.body.data.turfs.map((t) => t.id)).toEqual([TURF]);
    const slots = await request(app).get(`/api/owners/me/turfs/${TURF}/slots`).set(OWNER_AUTH);
    expect(slots.status).toBe(200);
    expect((await request(app).get('/api/owners/me/turfs').set(USER)).status).toBe(403);
  });

  it("can't lower capacity below the bookings already taken (409)", async () => {
    const id = await slotId({ ...SLOT, capacity: 2 });
    await bookAndPay(id, USER);
    await bookAndPay(id, USER2);
    const lower = await request(app)
      .patch(`/api/partners/me/turfs/${TURF}/slots/${id}`)
      .set(OWNER_AUTH)
      .send({ capacity: 1 });
    expect(lower.status).toBe(409);
    expect(lower.body.error.message).toMatch(/2 bookings are taken/);
  });
});

describe('availability', () => {
  it('shows price, places left, and counts older bookings from Turfs.timeSlots', async () => {
    const id = await slotId({ ...SLOT, capacity: 2 });
    let res = await availability();
    expect(res.status).toBe(200);
    expect(res.body.data.slots[0]).toMatchObject({
      slotId: id,
      court: 'Pitch A',
      price: 1000,
      amount: priceOf(1000).amount,
      spotsLeft: 2,
      status: 'available',
    });

    // A cart / WhatsApp booking for 6-7 PM that day takes one place.
    state.db.turfs.get(TURF).timeSlots.push({
      turfId: TURF,
      timeSlot: '6 PM - 7 PM',
      daySlot: toSlotDate(DAY).daySlot,
      monthSlot: toSlotDate(DAY).monthSlot,
      status: 'confirmed',
      bookingDate: `${DAY}T00:00:00.000Z`,
    });
    res = await availability();
    expect(res.body.data.slots[0]).toMatchObject({ booked: 1, spotsLeft: 1 });

    expect((await availability('2020-01-01')).status).toBe(400);
  });
});

describe('free slot', () => {
  it('is confirmed at once, mirrored into Turfs.timeSlots and shown to the owner', async () => {
    const id = await slotId({ ...SLOT, price: 0 });
    const res = await book(id);
    expect(res.status).toBe(201);
    expect(res.body.data.payment).toBeNull();
    const booking = res.body.data.booking;
    expect(booking).toMatchObject({ status: 'confirmed', amount: 0, paymentId: null });
    expect(booking.state.status.label).toBe('Booked');
    expect(state.notified).toContainEqual(['confirmed', booking.id]);
    expect(mirrors(booking.id)).toEqual([
      expect.objectContaining({ timeSlot: '6 PM - 7 PM', status: 'confirmed' }),
    ]);
    const owner = await partnerBookings();
    expect(owner.body.data.bookings.map((b) => b.id)).toEqual([booking.id]);
    expect(owner.body.data.summary).toMatchObject({ confirmed: 1, free: 1 });
    expect((await availability()).body.data.slots[0].status).toBe('full');
  });
});

describe('paid slot', () => {
  it('holds the place while paying, without showing the hold to the owner', async () => {
    const id = await slotId();
    const res = await book(id);
    expect(res.status).toBe(201);
    const { booking, payment } = res.body.data;
    expect(booking).toMatchObject({ status: 'awaiting_payment', amount: priceOf(1000).amount });
    expect(payment).toMatchObject({
      paymentId: booking.id,
      amount: Math.round(priceOf(1000).amount * 100),
      keyId: 'rzp_test_unit',
    });
    expect(mirrors(booking.id)[0]).toMatchObject({ status: 'pending' });
    expect((await availability()).body.data.slots[0]).toMatchObject({
      spotsLeft: 0,
      status: 'full',
    });
    expect((await partnerBookings()).body.data.bookings).toEqual([]);

    // Somebody else can't take the last place.
    const second = await book(id, USER2);
    expect(second.status).toBe(409);
    expect(second.body.error.message).toMatch(/full/);
  });

  it('a double tap or retry returns the same booking and Razorpay order', async () => {
    const id = await slotId();
    const first = await book(id, USER, { idempotencyKey: 'tap-key-0001' });
    const again = await book(id, USER, { idempotencyKey: 'tap-key-0001' });
    const plain = await book(id, USER);
    expect(again.status).toBe(200);
    expect(plain.status).toBe(200);
    expect(again.body.data.booking.id).toBe(first.body.data.booking.id);
    expect(plain.body.data.booking.id).toBe(first.body.data.booking.id);
    expect(again.body.data.payment.orderId).toBe(first.body.data.payment.orderId);
    expect(rzp.calls.createOrder).toBe(1);

    const other = await slotId({ ...SLOT, start: '20:00' });
    const reused = await book(other, USER, { idempotencyKey: 'tap-key-0001' });
    expect(reused.status).toBe(409);
  });

  it('is confirmed only by Razorpay: webhook, then the owner sees it', async () => {
    const id = await slotId();
    const { booking } = await bookAndPay(id);
    expect(stored(booking.id)).toMatchObject({ status: 'confirmed', payoutStatus: 'not_paid' });
    expect(mirrors(booking.id)[0]).toMatchObject({ status: 'confirmed' });
    expect(state.notified).toContainEqual(['confirmed', booking.id]);

    const status = await paymentStatus(booking.id);
    expect(status.body.data.payment.status).toBe('fulfilled');
    expect(status.body.data.result).toEqual({ turfBookingId: booking.id, status: 'confirmed' });

    const owner = await partnerBookings();
    expect(owner.body.data.bookings[0]).toMatchObject({
      id: booking.id,
      customer: { name: 'Player 1', phone: '9000000001' },
      payoutStatus: 'not_paid',
    });
    expect(owner.body.data.summary.collectedOnline).toBe(priceOf(1000).amount);
  });

  it('a lost webhook: the status read asks Razorpay and confirms', async () => {
    const id = await slotId();
    const res = await book(id);
    rzp.pay(res.body.data.payment.orderId); // paid, no webhook
    const status = await paymentStatus(res.body.data.booking.id);
    expect(status.body.data.payment.status).toBe('fulfilled');
    expect(stored(res.body.data.booking.id).status).toBe('confirmed');
  });
});

describe('Checkout closed', () => {
  it('nothing paid: cancelled, the place is free again and the owner never saw it', async () => {
    const id = await slotId();
    const { booking } = (await book(id)).body.data;
    const res = await cancel(booking.id);
    expect(res.status).toBe(200);
    expect(res.body.data.booking).toMatchObject({ status: 'cancelled' });
    expect(mirrors(booking.id)).toEqual([]);
    expect((await availability()).body.data.slots[0].spotsLeft).toBe(1);
    expect((await partnerBookings()).body.data.bookings).toEqual([]);
    expect((await book(id, USER2)).status).toBe(201);
  });

  it('the money went through: cancel confirms the booking instead', async () => {
    const id = await slotId();
    const { booking, payment } = (await book(id)).body.data;
    rzp.pay(payment.orderId); // webhook not here yet
    const res = await cancel(booking.id);
    expect(res.body.data.booking.status).toBe('confirmed');
  });

  it('paid after the cancel: refunded in full, never shown to the owner', async () => {
    const id = await slotId();
    const { booking, payment } = (await book(id)).body.data;
    await cancel(booking.id);
    const paid = rzp.pay(payment.orderId);
    await captured(paid);
    expect(stored(booking.id)).toMatchObject({ status: 'cancelled', refundStatus: 'refunded' });
    expect([...rzp.refunds_.values()]).toEqual([
      expect.objectContaining({ payment_id: paid.id, amount: paid.amount }),
    ]);
    expect((await partnerBookings()).body.data.bookings).toEqual([]);
    const mine = await request(app).get(`/api/turf-bookings/${booking.id}`).set(USER);
    expect(mine.body.data.booking.state.refund.label).toBe('Refunded');
  });
});

describe('owner cancels a slot date', () => {
  it('closes the date, refunds paid bookings in full and closes unpaid holds', async () => {
    const id = await slotId({ ...SLOT, capacity: 2 });
    const { booking: paidBooking, paid } = await bookAndPay(id, USER);
    const hold = (await book(id, USER2)).body.data;

    const res = await request(app)
      .post(`/api/partners/me/turfs/${TURF}/slots/${id}/cancel-date`)
      .set(OWNER_AUTH)
      .send({ date: DAY, reason: 'Floodlight repair' });
    expect(res.status).toBe(200);
    expect(res.body.data.cancelledBookings).toHaveLength(2);

    expect(stored(paidBooking.id)).toMatchObject({
      status: 'cancelled',
      cancelledBy: 'owner',
      cancelReason: 'Floodlight repair',
      refundStatus: 'refunded',
      refundAmount: priceOf(1000).amount,
      payoutStatus: 'none',
    });
    expect([...rzp.refunds_.values()]).toEqual([
      expect.objectContaining({ payment_id: paid.id, amount: paid.amount }),
    ]);
    expect(stored(hold.booking.id).status).toBe('cancelled');
    expect((await paymentsRepository.findById(hold.booking.id)).status).toBe('expired');
    expect(mirrors(paidBooking.id)).toEqual([]);

    // The date is closed: shown as blocked, nobody can book it.
    expect((await availability()).body.data.slots[0]).toMatchObject({ status: 'blocked' });
    expect((await book(id, USER)).status).toBe(409);

    // The unpaid hold's payment arrives late: refunded too.
    const late = rzp.pay(hold.payment.orderId);
    await captured(late);
    expect(stored(hold.booking.id)).toMatchObject({
      status: 'cancelled',
      refundStatus: 'refunded',
    });
  });
});

describe('after booking', () => {
  it('the owner marks the outcome only once the slot has started', async () => {
    const id = await slotId({ ...SLOT, price: 0 });
    const { booking } = (await book(id)).body.data;
    const early = await request(app)
      .post(`/api/partners/me/bookings/${booking.id}/outcome`)
      .set(OWNER_AUTH)
      .send({ outcome: 'completed' });
    expect(early.status).toBe(409);

    const owner = { uid: OWNER, isAdmin: false };
    const later = addMinutes(fromIst(DAY, '19:30'), 0);
    const done = await turfBookingsService.markOutcome(owner, booking.id, 'no_show', later);
    expect(done).toMatchObject({ status: 'no_show' });
    expect(mirrors(booking.id)).toEqual([]);
  });

  it('customer cancels before the cut-off (refund %), not after', async () => {
    const id = await slotId();
    const { booking } = await bookAndPay(id);
    const late = addMinutes(fromIst(DAY, '18:00'), -60);
    await expect(
      turfBookingsService.cancelByCustomer(UID, booking.id, undefined, late),
    ).rejects.toThrow(/up to 6 hours before/);
    const res = await cancel(booking.id);
    expect(res.body.data.booking).toMatchObject({ status: 'cancelled' });
    expect(stored(booking.id)).toMatchObject({
      refundStatus: 'refunded',
      refundAmount: priceOf(1000).amount,
    });
  });

  it('the owner cancels one booking: refunded in full, customer told why', async () => {
    const id = await slotId();
    const { booking } = await bookAndPay(id);
    const res = await request(app)
      .post(`/api/partners/me/bookings/${booking.id}/cancel`)
      .set(OWNER_AUTH)
      .send({ reason: 'Pitch waterlogged' });
    expect(res.status).toBe(200);
    expect(res.body.data.booking).toMatchObject({ status: 'cancelled' });
    expect(state.notified).toContainEqual([
      'cancelled',
      booking.id,
      expect.stringMatching(/Pitch waterlogged.*refunded/s),
    ]);
  });
});

describe('jobs and states', () => {
  it('expires holds whose time ran out and completes bookings nobody marked', async () => {
    const paidSlot = await slotId();
    const freeSlot = await slotId({ ...SLOT, start: '20:00', price: 0 });
    const hold = (await book(paidSlot)).body.data.booking;
    const free = (await book(freeSlot, USER2)).body.data.booking;

    const r = await turfBookingsService.runDueJobs({ now: addMinutes(new Date(), 31) });
    expect(r.expired).toBe(1);
    expect(stored(hold.id).status).toBe('expired');
    expect(mirrors(hold.id)).toEqual([]);

    const r2 = await turfBookingsService.runDueJobs({
      now: addMinutes(fromIst(DAY, '21:00'), 13 * 60),
    });
    expect(r2.completed).toBe(1);
    expect(stored(free.id).status).toBe('completed');
  });

  it('serves the state table both apps render', async () => {
    const res = await request(app).get('/api/turf-bookings/states');
    expect(res.body.data.booking.awaiting_payment.partner.visible).toBe(false);
    expect(res.body.data.booking.confirmed.customer.label).toBe('Booked');
    expect(res.body.data.refund.pending.customer.label).toBe('Refund in progress');
  });
});
