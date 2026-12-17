/**
 * Phase 6: HelloTick webhook + WhatsApp chatbot + booking notifications against DEV
 * Firestore. Outgoing WhatsApp messages are captured instead of sent.
 * Sessions, processed ids and chat logs created here are deleted; the dataset is reseeded.
 */
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => {
  process.env.HELLOTICK_WEBHOOK_SECRET = 'test-hellotick-webhook-secret';
  process.env.HELLOTICK_WEBHOOK_ACCEPT_QUERY_SECRET = 'true';
  return { sent: [], counter: 0 };
});

vi.mock('#src/modules/whatsapp/whatsapp-sender.js', async (importOriginal) => {
  const original = await importOriginal();
  return {
    ...original,
    sendWhatsAppText: async (phone, message, { event } = {}) => {
      state.sent.push({ to: original.whatsappNumber(phone), message, event });
      return { ok: true };
    },
    sendWhatsAppTemplate: async (phone, name, params, { event } = {}) => {
      state.sent.push({ to: original.whatsappNumber(phone), template: name, params, event });
      return { ok: true };
    },
  };
});

const { createApp } = await import('#src/app.js');
const { COLLECTIONS, collection } = await import('#src/infrastructure/collections.js');
const { toSlotDate } = await import('#src/modules/bookings/booking-date.js');
const { todayInIndia } = await import('#src/modules/v1/v1-slots.js');
const { bookingNotifications } =
  await import('#src/modules/notifications/booking-notifications.js');
const { maskPhone } = await import('#src/modules/users/phone.js');
const { FAKE, seedDataset } = await import('../fixtures/firestore-fixtures.js');

const app = createApp();
const SECRET = { 'x-webhook-secret': 'test-hellotick-webhook-secret' };
const PLAYER = '+919000000150';
const STRANGER = '+919000000151';
const OWNER = FAKE.PHONE; // phone on the fake owner account (owns TURF_ID)
const LEGACY_OWNER = FAKE.PHONE_2; // owner without a linked turf
const PHONES = [PLAYER, STRANGER, OWNER, LEGACY_OWNER];
const messageIds = [];

const today = toSlotDate(todayInIndia());
const turfRef = () => collection(COLLECTIONS.TURFS).doc(FAKE.TURF_ID);
const todaySlots = async () =>
  ((await turfRef().get()).data().timeSlots ?? []).filter((b) => b.monthSlot === today.monthSlot);

/** Sends one WhatsApp message through the webhook, returns the bot's replies. */
async function say(from, text, { id } = {}) {
  state.sent.length = 0;
  const messageId = id ?? `testMsg${Date.now()}${(state.counter += 1)}`;
  messageIds.push(messageId);
  const res = await request(app)
    .post('/api/hellotick/webhook')
    .set(SECRET)
    .send({
      event: 'message.received',
      data: {
        value: {
          contacts: [{ wa_id: from.slice(1) }],
          messages: [{ id: messageId, from: from.slice(1), text: { body: text } }],
        },
      },
    });
  expect(res.status).toBe(200);
  return { res, replies: state.sent.map((m) => m.message), sent: [...state.sent] };
}

async function cleanup() {
  for (const phone of PHONES) {
    await collection(COLLECTIONS.WHATSAPP_SESSIONS).doc(phone).delete();
    const logs = await collection(COLLECTIONS.WHATSAPP_CHAT_LOGS)
      .where('phone', '==', maskPhone(phone))
      .get();
    await Promise.all(logs.docs.map((d) => d.ref.delete()));
  }
  await Promise.all(
    messageIds.map((id) => collection(COLLECTIONS.WHATSAPP_PROCESSED_MESSAGES).doc(id).delete()),
  );
}

beforeAll(async () => {
  await seedDataset();
  // Today: a paid player booking at 6 PM and an active split-payment hold at 9 AM.
  const base = { turfId: FAKE.TURF_ID, daySlot: today.daySlot, monthSlot: today.monthSlot };
  const slots = (await turfRef().get()).data().timeSlots;
  await turfRef().update({
    timeSlots: [
      ...slots,
      {
        ...base,
        timeSlot: '6 PM - 7 PM',
        status: 'confirmed',
        userUid: FAKE.USER_UID,
        price: 800,
        transactionId: 'pay_TESTWA0001',
      },
      {
        ...base,
        timeSlot: '9 AM - 10 AM',
        status: 'blocked',
        splitGroupId: 'testSplitHold',
        holdExpiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
        userUid: FAKE.USER_UID,
      },
    ],
  });
});

beforeEach(() => {
  state.sent.length = 0;
});

afterAll(async () => {
  await cleanup();
  await seedDataset();
});

describe('webhook', () => {
  it('requires the secret (header, or ?secret= during switch-over)', async () => {
    const body = { event: 'message.status.update', data: {} };
    expect((await request(app).post('/api/hellotick/webhook').send(body)).status).toBe(401);
    expect(
      (
        await request(app)
          .post('/api/hellotick/webhook')
          .set('x-webhook-secret', 'wrong')
          .send(body)
      ).status,
    ).toBe(401);
    expect((await request(app).post('/api/hellotick/webhook').set(SECRET).send(body)).body).toEqual(
      {
        ok: true,
        supported: true,
      },
    );
    expect(
      (
        await request(app)
          .post('/api/hellotick/webhook?secret=test-hellotick-webhook-secret')
          .send(body)
      ).status,
    ).toBe(200);
    expect((await request(app).post('/api/hellotick/webhook').set(SECRET).send({})).status).toBe(
      400,
    );
    expect((await request(app).get('/api/hellotick/webhook')).body.status).toBe('ok');
  });

  it('handles a retried message id once', async () => {
    const first = await say(PLAYER, 'HI', { id: 'testMsgDuplicate0001' });
    expect(first.replies).toHaveLength(1);
    const again = await say(PLAYER, 'HI', { id: 'testMsgDuplicate0001' });
    expect(again.res.body.deduped).toBe(true);
    expect(again.replies).toHaveLength(0);
  });
});

describe('player flow', () => {
  it('city -> turf -> real availability -> booking link', async () => {
    expect((await say(PLAYER, 'hi')).replies[0]).toContain('Welcome to TurfBuddie');

    const cities = (await say(PLAYER, 'PLAYERS')).replies[0];
    expect(cities).toContain('Nagpur');
    const turfs = (await say(PLAYER, 'nagpur')).replies[0];
    expect(turfs).toContain('Test Turf Alpha');
    expect(turfs).not.toContain('Test Turf Legacy'); // inactive / no city

    const slots = (await say(PLAYER, 'Test Turf Alpha')).replies[0];
    expect(slots).toContain('~~6 PM - 7 PM~~ ❌'); // the old bot showed every slot as free
    expect(slots).toContain('~~9 AM - 10 AM~~ ❌'); // split-payment hold
    expect(slots).toContain('*7 PM - 8 PM* ✅');

    expect((await say(PLAYER, '6 PM')).replies[0]).toContain('already BOOKED');
    expect((await say(PLAYER, '7 pm today')).replies[0]).toContain('AVAILABLE');
    expect((await say(PLAYER, 'BOOK 6 PM')).replies[0]).toContain('already booked');
    expect((await say(PLAYER, 'BOOK 6 TO 8 PM')).replies[0]).toContain('one slot at a time');

    const link = (await say(PLAYER, 'BOOK 7 PM')).replies[0];
    expect(link).toContain(
      `/turfs/${FAKE.TURF_ID}?date=${todayInIndia()}&slot=7%20PM%20-%208%20PM`,
    );
    expect(await todaySlots()).not.toContainEqual(
      expect.objectContaining({ timeSlot: '7 PM - 8 PM' }),
    );
  });
});

describe('owner panel', () => {
  it('opens only for the owner’s own WhatsApp number', async () => {
    expect((await say(STRANGER, 'OWNERS')).replies[0]).toContain('not registered as a turf owner');
    expect((await say(LEGACY_OWNER, 'OWNERS')).replies[0]).toContain('no turf is linked');

    // A session left by the old bot ("verified" by typing a number) grants nothing.
    await collection(COLLECTIONS.WHATSAPP_SESSIONS).doc(STRANGER).set({
      ownerVerified: true,
      ownerTurfId: FAKE.TURF_ID,
      ownerTurfName: 'Test Turf Alpha',
      waitingFor: 'owner_command',
    });
    expect((await say(STRANGER, 'BLOCK 8 AM')).replies[0]).toContain("didn't understand");
    expect((await todaySlots()).some((b) => b.timeSlot === '8 AM - 9 AM')).toBe(false);

    const panel = (await say(OWNER, 'OWNERS')).replies[0];
    expect(panel).toContain('Verified! Welcome, Test Owner');
    expect(panel).toContain('❌ ~6 PM - 7 PM~ booked');
  });

  it('blocks, unblocks, books offline, reports and cancels', async () => {
    await say(OWNER, 'OWNERS');

    expect((await say(OWNER, 'BLOCK 8 AM')).replies[0]).toContain('BLOCKED: 8 AM - 9 AM');
    expect((await say(OWNER, 'BLOCK 6 PM')).replies[0]).toContain("can't block");
    expect((await say(OWNER, 'UNBLOCK 8 AM')).replies[0]).toContain('UNBLOCKED');

    await say(OWNER, 'CLOSE ALL');
    expect((await say(OWNER, 'OPEN ALL')).replies[0]).toContain('DAY OPENED');
    // Split-payment hold survives OPEN ALL (the old bot removed it).
    expect(await todaySlots()).toContainEqual(
      expect.objectContaining({ splitGroupId: 'testSplitHold', status: 'blocked' }),
    );

    const booked = (await say(OWNER, 'BOOK 10 AM TO 12 PM')).replies[0];
    expect(booked).toContain('Booking Confirmed');
    const ref = booked.match(/Ref: \*(TB-\d{4}-\d{4})\*/)[1];
    expect((await todaySlots()).filter((b) => b.refCode === ref).map((b) => b.status)).toEqual([
      'booked_offline',
      'booked_offline',
    ]);

    const report = (await say(OWNER, 'REPORT TODAY')).replies[0];
    expect(report).toContain(`${ref} (offline)`);
    expect(report).toContain('pay_TESTWA0001 (paid)');

    expect((await say(OWNER, `CANCEL ${ref}`)).replies[0]).toContain('Booking Cancelled');
    expect((await say(OWNER, 'CANCEL pay_TESTWA0001')).replies[0]).toContain(
      'process the refund manually',
    );

    expect((await say(OWNER, 'LOGOUT')).replies[0]).toContain('Logged out');
    expect((await say(OWNER, 'REPORT TODAY')).replies[0]).toContain("didn't understand");
  });
});

describe('booking notifications', () => {
  it('messages the customer and the owner with the booking details', async () => {
    const result = await bookingNotifications.bookingConfirmed({
      turfId: FAKE.TURF_ID,
      userUid: FAKE.USER_UID,
      daySlot: 'Friday',
      monthSlot: '12 Mar',
      timeSlots: ['6 AM - 7 AM'],
      bookingId: 'pay_TESTNOTIFY',
      amount: 812,
    });
    expect(result).toEqual({ customer: 'sent', owner: 'sent' });
    const [customer, owner] = state.sent;
    expect(customer).toMatchObject({ to: FAKE.PHONE, event: 'booking_confirmation_customer' });
    expect(customer.message).toContain(
      'Hi Test User, your booking at *Test Turf Alpha* is confirmed',
    );
    expect(customer.message).toContain('₹812.00');
    expect(owner.message).toContain('👤 Customer: Test User');
  });
});
