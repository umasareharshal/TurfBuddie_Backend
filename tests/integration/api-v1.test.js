/**
 * v1 partner API (HelloTick bot) against DEV Firestore with the seeded fake dataset.
 * Bookings are made on future test dates and the dataset is reset afterwards.
 */
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const KEYS = vi.hoisted(() => {
  const { createHash } = process.getBuiltinModule('node:crypto');
  const v1 = 'tb_v1_integration_test_key_0123456789abcdefghijk';
  const legacy = 'legacy-outbound-hellotick-key-123';
  process.env.V1_API_KEYS = `hellotick-bot:${createHash('sha256').update(v1).digest('hex')}`;
  process.env.V1_ACCEPT_LEGACY_HELLOTICK_KEY = 'true';
  process.env.HELLOTICK_API_KEY = legacy;
  return { v1, legacy, venue: 'testVenueKey_for_turf_alpha_00001' };
});

const { createApp } = await import('#src/app.js');
const { COLLECTIONS, collection } = await import('#src/infrastructure/collections.js');
const { bookingsRepository } = await import('#src/modules/bookings/bookings.repository.js');
const { FAKE, seedDataset } = await import('../fixtures/firestore-fixtures.js');

const app = createApp();
const key = (k) => ({ Authorization: `Bearer ${k}` });
const BOT = key(KEYS.v1);
const OWNER = { email: 'test.owner@example.com', owner_phone: '0000000001' };
const BOOK_DATE = '2026-12-15';

const slotsOn = async (date) =>
  (await request(app).get(`/api/v1/venues/${FAKE.TURF_ID}/slots?date=${date}`).set(BOT)).body.slots;
const statusOf = (slots, time) => slots.find((s) => s.time === time).status;

beforeAll(async () => {
  await seedDataset();
  await collection(COLLECTIONS.TURFS).doc(FAKE.TURF_ID).update({ hellotickApiKey: KEYS.venue });
});

afterAll(seedDataset);

describe('API keys', () => {
  it('rejects missing and wrong keys in the v1 shape', async () => {
    const missing = await request(app).get('/api/v1/venues');
    expect(missing.status).toBe(401);
    expect(missing.body).toEqual({ success: false, message: 'Invalid or missing API key' });
    expect((await request(app).get('/api/v1/venues').set(key('tb_v1_wrong'))).status).toBe(401);
  });

  it('accepts a V1_API_KEYS key and, during the switch-over, the old HelloTick key', async () => {
    expect((await request(app).get('/api/v1/venues').set(BOT)).status).toBe(200);
    expect((await request(app).get('/api/v1/venues').set(key(KEYS.legacy))).status).toBe(200);
  });

  it('limits a per-venue key to its own venue', async () => {
    const venueKey = key(KEYS.venue);
    const { venues } = (await request(app).get('/api/v1/venues').set(venueKey)).body;
    expect(venues.map((v) => v.id)).toEqual([FAKE.TURF_ID]);
    const other = await request(app)
      .get(`/api/v1/venues/${FAKE.LEGACY_TURF_ID}/slots`)
      .set(venueKey);
    expect(other.status).toBe(403);
    expect(other.body).toEqual({
      success: false,
      message: 'This API key is not valid for this venue.',
    });
  });
});

describe('venues and slots', () => {
  it('lists active venues with city and sport text', async () => {
    const res = await request(app).get('/api/v1/venues?search=alpha').set(BOT);
    expect(res.body).toMatchObject({ success: true, total: 1 });
    expect(res.body.venues[0]).toEqual({
      id: FAKE.TURF_ID,
      name: 'Test Turf Alpha',
      sport: 'Cricket, Football',
      city: 'Nagpur',
      address: '1 Test Road, Nagpur',
      price: 800,
      rating: 4.2,
    });
  });

  it('shows offline bookings as booked (was shown as free) and blocks as blocked', async () => {
    const may24 = await slotsOn('2026-05-24');
    expect(may24).toHaveLength(15);
    expect(statusOf(may24, '10 AM')).toBe('booked'); // "Confirmed" (old capitalised status)
    expect(statusOf(may24, '6 PM')).toBe('booked'); // booked_offline
    expect(statusOf(may24, '7 AM')).toBe('available');
    expect(statusOf(await slotsOn('2026-05-25'), '7 AM')).toBe('blocked');
  });

  it('validates the date', async () => {
    const res = await request(app)
      .get(`/api/v1/venues/${FAKE.TURF_ID}/slots?date=24-05-2026`)
      .set(BOT);
    expect(res.body).toEqual({ success: false, message: 'date must be YYYY-MM-DD' });
  });
});

describe('booking from WhatsApp', () => {
  const book = (body) =>
    request(app).post(`/api/v1/venues/${FAKE.TURF_ID}/book`).set(BOT).send(body);
  const order = {
    slot_id: 4,
    customer_name: 'WhatsApp Tester',
    customer_phone: '9000000501',
    date: BOOK_DATE,
  };

  it('books with the web label, holds for 30 minutes and blocks the slot for the web app too', async () => {
    const res = await book(order);
    expect(res.status).toBe(200);
    expect(res.body.booking).toMatchObject({
      venue: 'Test Turf Alpha',
      time: '09:00 – 10:00',
      time_label: '9 AM',
      price: 800,
      payment_status: 'pending',
      customer_phone: '+919000000501',
    });
    expect(res.body.booking.ref_code).toMatch(/^TB-\d{4}-\d{4}$/);
    const holdMinutes = (Date.parse(res.body.booking.hold_expires_at) - Date.now()) / 60_000;
    expect(holdMinutes).toBeGreaterThan(29);
    expect(holdMinutes).toBeLessThanOrEqual(30);

    const stored = (await bookingsRepository.listByTurfAndDate(FAKE.TURF_ID, BOOK_DATE))[0];
    expect(stored).toMatchObject({
      timeSlot: '9 AM - 10 AM',
      status: 'pending',
      source: 'whatsapp',
    });

    const web = await request(app).get(`/api/turfs/${FAKE.TURF_ID}/bookings?date=${BOOK_DATE}`);
    expect(web.body.bookedSlots).toContain('9 AM - 10 AM');
  });

  it('refuses a taken slot with 409 and frees it once the hold expires', async () => {
    const taken = await book(order);
    expect(taken.status).toBe(409);
    expect(taken.body).toEqual({ success: false, message: 'Slot already booked', slot: '9 AM' });

    await bookingsRepository.replace(FAKE.TURF_ID, (stored) =>
      stored.map((b) => (b.refCode ? { ...b, holdExpiresAt: '2026-01-01T00:00:00.000Z' } : b)),
    );
    expect(statusOf(await slotsOn(BOOK_DATE), '9 AM')).toBe('available');
    expect((await book({ ...order, customer_phone: '+91 90000 00502' })).status).toBe(200);
  });

  it('rejects past dates and bad input', async () => {
    expect((await book({ ...order, date: '2026-01-01' })).body).toEqual({
      success: false,
      message: 'Cannot book a date in the past',
    });
    expect((await book({ slot_id: 4 })).body).toEqual({
      success: false,
      message: 'Missing required fields: slot_id, customer_name, customer_phone, date',
    });
    expect((await book({ ...order, slot_id: 99 })).status).toBe(400);
  });

  it('finds a player’s bookings by phone in any format, with play date and status', async () => {
    const res = await request(app).get('/api/v1/player/bookings?phone=%2B91%209000000501').set(BOT);
    expect(res.body.success).toBe(true);
    expect(res.body.bookings[0]).toMatchObject({
      venue: 'Test Turf Alpha',
      date: BOOK_DATE,
      time: '9 AM - 10 AM',
      payment_status: 'expired',
    });
  });
});

describe('owner endpoints (email + owner_phone)', () => {
  const ownerGet = (path, params) =>
    request(app).get(`/api/v1/owner/${path}`).query(params).set(BOT);

  it('require the owner’s phone number to match', async () => {
    expect((await ownerGet('dashboard', { email: OWNER.email })).body).toEqual({
      success: false,
      message: 'owner_phone is required',
    });
    const wrong = await ownerGet('dashboard', { ...OWNER, owner_phone: '9999999999' });
    expect(wrong.status).toBe(403);
    expect(wrong.body.message).toBe('owner_phone does not match this owner account.');
    expect((await ownerGet('dashboard', { ...OWNER, email: 'nobody@example.com' })).status).toBe(
      404,
    );
  });

  it('verify-email confirms the owner and venue', async () => {
    const res = await request(app).post('/api/v1/owner/verify-email').set(BOT).send(OWNER);
    expect(res.body).toMatchObject({
      success: true,
      owner: { name: 'Test Owner', venue_id: FAKE.TURF_ID, venue: 'Test Turf Alpha' },
    });
  });

  it('dashboard and report count offline bookings as paid revenue', async () => {
    const dashboard = (await ownerGet('dashboard', { ...OWNER, date: '2026-05-24' })).body;
    expect(dashboard.summary).toEqual({
      total_bookings: 2,
      total_revenue: 2000,
      pending_payments: 0,
      paid_payments: 2,
    });
    expect(dashboard.bookings.map((b) => b.customer).sort()).toEqual([
      'Player',
      'Walk-in Test Player',
    ]);
    expect(dashboard.slots_overview.find((s) => s.time === '6 PM').status).toBe('booked');

    const report = (await ownerGet('report', { ...OWNER, date: '2026-05-24' })).body;
    expect(report).toMatchObject({
      total_bookings: 2,
      total_revenue: 2000,
      paid_revenue: 2000,
      pending_revenue: 0,
    });
  });

  it('slots show who booked', async () => {
    const { slots } = (await ownerGet('slots', { ...OWNER, date: '2026-05-24' })).body;
    expect(slots.find((s) => s.time === '6 PM')).toEqual({
      id: 13,
      time: '6 PM',
      status: 'booked',
      booked_by: 'Walk-in Test Player',
    });
  });

  it('block / unblock only touch owner blocks', async () => {
    const toggle = (body) =>
      request(app)
        .post('/api/v1/owner/slot/toggle')
        .set(BOT)
        .send({ ...OWNER, date: '2026-12-16', ...body });

    const blocked = await toggle({ time: '8 AM', action: 'block' });
    expect(blocked.body).toEqual({
      success: true,
      message: '8 AM — BLOCKED',
      slot: { time: '8 AM', status: 'blocked', date: '2026-12-16' },
    });
    expect(statusOf(await slotsOn('2026-12-16'), '8 AM')).toBe('blocked');
    expect((await toggle({ time: '8 AM', action: 'block' })).status).toBe(200); // already blocked

    const booked = await toggle({ time: '9 AM', action: 'block', date: BOOK_DATE });
    expect(booked.status).toBe(422);
    expect(booked.body.message).toBe('Cannot block a slot that is already booked');

    expect((await toggle({ time: '8 AM - 9 AM', action: 'unblock' })).body.message).toBe(
      '8 AM — UNBLOCKED',
    );
    expect(statusOf(await slotsOn('2026-12-16'), '8 AM')).toBe('available');
    const again = await toggle({ time: '8 AM', action: 'unblock' });
    expect(again.status).toBe(422);
    expect(again.body.message).toBe('Slot is not blocked');
  });
});
