/**
 * Group bookings, offline: POST /api/orders/group (one Razorpay Payment Link per member),
 * payment_link.paid / payment.captured webhooks, the 30-minute all-or-nothing deadline,
 * automatic refunds (initiated -> processed / failed, retries, reconciliation, admin), late
 * payments, WhatsApp + email messages and the development logs.
 *
 * Repositories are in memory, Razorpay is a fake (orders, payment links, payments, refunds),
 * and the WhatsApp / email providers are fakes behind the REAL notification dispatcher, so
 * the messages, recipients and delivery records are the production ones. No network.
 */
import { createHmac } from 'node:crypto';

import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => {
  process.env.RAZORPAY_KEY_SECRET = 'unit-key-secret';
  process.env.RAZORPAY_WEBHOOK_SECRET = 'unit-webhook-secret';
  process.env.PLATFORM_FEE_RATE = '0'; // ₹400 x 2 slots = ₹800 exactly
  const db = {
    turfs: new Map(),
    bookings: new Map(),
    carts: new Map(),
    accounts: new Map(),
    history: new Map(),
    coupons: new Map(),
    redemptions: new Map(),
    orders: new Map(),
    deliveries: new Map(),
  };
  const rzp = {
    seq: 0,
    orders: [],
    links: new Map(), // plink id -> link entity (with payments)
    failLinkAt: null, // index of the member whose link creation fails
    cancelled: [],
    refundCalls: [],
    refunds: new Map(), // paymentId -> [{ id, amount, status }]
    failRefund: new Set(), // payment ids whose refund request fails
    payments: new Map(),
  };
  const fakeAuth = {
    async verifyIdToken(token) {
      const admin = /^test:admin:(.+)$/.exec(token);
      if (admin) return { uid: admin[1], admin: true };
      const match = /^test:user:(.+)$/.exec(token);
      if (!match) throw Object.assign(new Error('bad'), { code: 'auth/argument-error' });
      return { uid: match[1] };
    },
  };
  const sent = []; // [channel, event, recipient, message]
  const providerResult = { whatsapp: null, email: null, push: null }; // null = sent
  return { db, rzp, fakeAuth, sent, providerResult, dev: false, seq: { order: 0 } };
});

vi.mock('#src/config/index.js', async (importOriginal) => {
  const { config } = await importOriginal();
  return {
    config: {
      ...config,
      get isDevelopment() {
        return state.dev;
      },
      notifications: {
        ...config.notifications,
        get splitPaymentDelivery() {
          return state.delivery;
        },
      },
    },
  };
});

vi.mock('#src/infrastructure/firebase.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getAdminAuth: () => state.fakeAuth,
  getDb: () => ({ runTransaction: (work) => work({}) }),
}));

vi.mock('#src/modules/payments/gateways/razorpay.api.js', async (importOriginal) => {
  const original = await importOriginal();
  const { rzp } = state;
  return {
    ...original,
    razorpayApi: {
      ...original.razorpayApi,
      keyId: () => 'rzp_test_unit',
      async createOrder({ amountPaise, notes, capture }) {
        const id = `order_RZP${++rzp.seq}`;
        rzp.orders.push({ id, amountPaise, notes, capture });
        return { id, amount: amountPaise, currency: 'INR' };
      },
      async createPaymentLink(link) {
        const n = ++rzp.seq;
        if (rzp.failLinkAt !== null && Number(link.notes.shareIndex) === rzp.failLinkAt) {
          throw new Error('Razorpay: service unavailable');
        }
        const entity = {
          id: `plink_T${n}`,
          short_url: `https://rzp.io/i/t${n}`,
          status: 'created',
          amount: link.amountPaise,
          reference_id: link.referenceId,
          notes: link.notes,
          customer: link.customer,
          expire_by: link.expireBy ? Math.floor(link.expireBy.getTime() / 1000) : null,
          notify: link.notify,
          order_id: null,
          payments: null,
        };
        rzp.links.set(entity.id, entity);
        return structuredClone(entity);
      },
      async fetchPaymentLink(id) {
        return structuredClone(rzp.links.get(id));
      },
      async cancelPaymentLink(id) {
        const link = rzp.links.get(id);
        if (['paid', 'cancelled', 'expired'].includes(link.status)) return { status: link.status };
        link.status = 'cancelled';
        rzp.cancelled.push(id);
        return { status: 'cancelled' };
      },
      async createRefund(paymentId, { amount, speed, notes }) {
        rzp.refundCalls.push({ paymentId, amountPaise: amount, speed, notes });
        if (rzp.failRefund.has(paymentId)) {
          throw Object.assign(new Error('Gateway timeout'), { statusCode: 504 });
        }
        const list = rzp.refunds.get(paymentId) ?? [];
        const refund = {
          id: `rfnd_${paymentId}_${list.length + 1}`,
          payment_id: paymentId,
          amount,
          status: 'pending',
        };
        rzp.refunds.set(paymentId, [...list, refund]);
        return { ...refund, notes };
      },
      async fetchPaymentRefunds(paymentId) {
        return structuredClone(rzp.refunds.get(paymentId) ?? []);
      },
      fetchOrder: async () => ({ notes: {} }),
      fetchPayment: async (id) => rzp.payments.get(id) ?? { id, status: 'captured' },
      fetchOrderPayments: async (orderId) =>
        [...rzp.payments.values()].filter((p) => p.order_id === orderId),
    },
  };
});

vi.mock('#src/modules/notifications/providers/whatsapp.provider.js', () => ({
  whatsappProvider: {
    channel: 'whatsapp',
    async send({ phone, template, text, event }) {
      if (state.providerResult.whatsapp) return state.providerResult.whatsapp;
      state.sent.push(['whatsapp', event, phone, { text, template }]);
      return { status: 'sent', messageId: `wa_${state.sent.length}` };
    },
  },
}));

vi.mock('#src/modules/notifications/providers/push.provider.js', () => ({
  pushProvider: {
    channel: 'push',
    async send({ to, title, body, data, event }) {
      if (state.providerResult.push) return state.providerResult.push;
      (state.pushed ??= []).push({ event, to, title, body, data });
      return { status: 'sent', messageId: `push_${state.pushed.length}` };
    },
  },
}));

vi.mock('#src/modules/notifications/providers/email.provider.js', () => ({
  emailProvider: {
    channel: 'email',
    async send({ to, subject, html, text, event }) {
      if (state.providerResult.email) return state.providerResult.email;
      state.sent.push(['email', event, to, { subject, html, text }]);
      return { status: 'sent', messageId: `em_${state.sent.length}` };
    },
  },
}));

vi.mock('#src/modules/notifications/notification-deliveries.repository.js', () => ({
  deliveryId: (orderId, event, index, channel) => `${orderId}_${event}_${index}_${channel}`,
  notificationDeliveriesRepository: {
    async claim(id, data) {
      const existing = state.db.deliveries.get(id);
      if (existing) return { claimed: false, status: existing.status };
      state.db.deliveries.set(id, { ...data, status: 'sending' });
      return { claimed: true };
    },
    async complete(id, result) {
      state.db.deliveries.set(id, { ...state.db.deliveries.get(id), ...result });
    },
    async listByOrder(orderId) {
      return [...state.db.deliveries.values()].filter((d) => d.orderId === orderId);
    },
  },
}));

vi.mock('#src/modules/notifications/booking-notifications.js', () => ({
  bookingNotifications: { bookingConfirmed: async () => {}, refunded: async () => {} },
}));

vi.mock('#src/modules/turfs/turfs.repository.js', () => ({
  turfsRepository: { findById: async (id) => state.db.turfs.get(id) ?? null },
}));

vi.mock('#src/modules/bookings/bookings.repository.js', async () => {
  const { normalizeBooking } = await import('#src/modules/bookings/booking.model.js');
  const stored = (turfId) => state.db.bookings.get(turfId) ?? [];
  return {
    bookingsRepository: {
      listByTurf: async (turfId) => stored(turfId).map((raw) => normalizeBooking(raw, turfId)),
      append: async (turfId, list) => {
        state.db.bookings.set(turfId, [...stored(turfId), ...list]);
      },
      replace: async (turfId, change) => {
        const next = change(stored(turfId).slice());
        state.db.bookings.set(turfId, next);
        return next.map((raw) => normalizeBooking(raw, turfId));
      },
    },
  };
});

vi.mock('#src/modules/cart/carts.repository.js', () => ({
  cartsRepository: {
    findByUser: async () => null,
    delete: async () => {},
    deleteIfFor: async () => {},
    keepUntil: async () => {},
  },
}));

vi.mock('#src/modules/loyalty/loyalty.repository.js', () => ({
  loyaltyRepository: {
    getAccount: async () => ({ exists: false, balance: 0, holds: {} }),
    saveAccount: async () => {},
    setHolds: async () => {},
    findHistoryEntry: async () => null,
    addHistory: async (entry, { id }) => state.db.history.set(id, entry),
  },
}));

vi.mock('#src/modules/coupons/coupons.repository.js', () => ({
  couponsRepository: { findByCode: async () => null, countRedemptions: async () => 0 },
}));

vi.mock('#src/modules/orders/orders.repository.js', async () => {
  const { normalizeOrder, orderUpdateSchema, orderWriteSchema } =
    await import('#src/modules/orders/order.model.js');
  const { toEntity } = await import('#src/core/db/entity.js');
  const entity = (id) => toEntity(id, structuredClone(state.db.orders.get(id)), normalizeOrder);
  const all = () => [...state.db.orders.keys()].map(entity);
  return {
    ordersRepository: {
      newId: () => `testOrder${++state.seq.order}`,
      findById: async (id) => (state.db.orders.has(id) ? entity(id) : null),
      findBySplitGroupId: async (gid) => all().find((o) => o.splitGroupId === gid) ?? null,
      findByRazorpayOrderId: async (rid) =>
        all().find((o) => o.raw.razorpayOrderIds.includes(rid)) ?? null,
      findByRazorpayPaymentId: async (pid) =>
        all().find((o) => o.raw.razorpayPaymentIds.includes(pid)) ?? null,
      findByPaymentLinkId: async (lid) =>
        all().find((o) => (o.raw.paymentLinkIds ?? []).includes(lid)) ?? null,
      listByStatus: async (status) => all().filter((o) => o.status === status),
      listByUser: async (uid) => all().filter((o) => o.userUid === uid),
      listOpen: async () => all().filter((o) => o.open === true),
      create: async (id, data) => state.db.orders.set(id, orderWriteSchema.parse(data)),
      update: async (id, patch) =>
        state.db.orders.set(id, { ...state.db.orders.get(id), ...orderUpdateSchema.parse(patch) }),
    },
  };
});

vi.mock('#src/modules/users/users.repository.js', () => ({
  usersRepository: {
    findById: async (uid) => ({ id: uid, name: 'Profile', email: 'p@example.com', phone: '' }),
  },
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

const { createApp } = await import('#src/app.js');
const { lifecycleSettings } = await import('#src/modules/orders/order-lifecycle.js');
const { orderExpiry } = await import('#src/modules/orders/order-expiry.js');
const { ordersService } = await import('#src/modules/orders/orders.service.js');
const { ordersRepository } = await import('#src/modules/orders/orders.repository.js');

const app = createApp();
const UID = 'groupOrganizerUid0000001';
const OTHER_UID = 'otherOrganizerUid0000002';
const AUTH = { Authorization: `Bearer test:user:${UID}` };
const OTHER = { Authorization: `Bearer test:user:${OTHER_UID}` };
const ADMIN = { Authorization: 'Bearer test:admin:adminUid000000000000001' };
const TURF_ID = 'groupTurfId0000000000001';
const SLOTS = ['2 PM - 3 PM', '3 PM - 4 PM'];
const MINUTE = 60_000;

const MEMBERS = [
  { name: 'Rahul', phone: '9876543210', email: 'member1@gmail.com' },
  { name: 'Amit', phone: '9876543211', email: 'member2@gmail.com' },
  { name: 'Sagar', phone: '9876543212', email: 'member3@gmail.com' },
  { name: 'Rohit', phone: '9876543213', email: 'member4@gmail.com' },
];
const groupBody = (overrides = {}) => ({
  turfId: TURF_ID,
  timeSlots: SLOTS,
  date: '2027-03-14',
  sport: 'Football',
  format: '7v7',
  members: MEMBERS,
  ...overrides,
});

const hmac = (secret, payload) => createHmac('sha256', secret).update(payload).digest('hex');
let eventSeq = 0;

/** A webhook signed like Razorpay does. */
function sendEvent(event, payload, eventId = `evt_${++eventSeq}`) {
  const body = JSON.stringify({ event, payload });
  return request(app)
    .post('/api/payment/webhook')
    .set('Content-Type', 'application/json')
    .set('x-razorpay-signature', hmac('unit-webhook-secret', body))
    .set('x-razorpay-event-id', eventId)
    .send(body);
}

const flush = async () => {
  for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

const createGroup = (body = groupBody(), auth = AUTH) =>
  request(app).post('/api/orders/group').set(auth).send(body);

const order = (id) => state.db.orders.get(id);
const turfBookings = () => state.db.bookings.get(TURF_ID) ?? [];
const holds = () => turfBookings().filter((b) => b.status === 'pending');
const booked = () => turfBookings().filter((b) => b.status === 'confirmed');
const linkOf = (orderId, index) => state.rzp.links.get(order(orderId).shares[index].paymentLinkId);
const sentFor = (event) => state.sent.filter(([, e]) => e === event);

/**
 * A member pays their link: Razorpay captures it and sends payment_link.paid.
 * @param {{ at?: Date, webhook?: boolean, eventId?: string }} options
 *   webhook false: the payment happens at Razorpay but the webhook never arrives.
 */
async function pay(orderId, index, { at = new Date(), webhook = true, eventId } = {}) {
  const link = linkOf(orderId, index);
  const paymentId = `pay_${orderId}_${index}_${state.rzp.seq++}`;
  const payment = {
    id: paymentId,
    entity: 'payment',
    amount: link.amount,
    currency: 'INR',
    status: 'captured',
    order_id: `order_LINK_${link.id}`,
    created_at: Math.floor(at.getTime() / 1000),
    notes: link.notes,
  };
  link.status = 'paid';
  link.order_id = payment.order_id;
  link.payments = [
    ...(link.payments ?? []),
    {
      payment_id: paymentId,
      amount: link.amount,
      status: 'captured',
      created_at: payment.created_at,
      plink_id: link.id,
    },
  ];
  if (webhook) {
    const res = await sendEvent(
      'payment_link.paid',
      { payment_link: { entity: structuredClone(link) }, payment: { entity: payment } },
      eventId,
    );
    expect(res.status).toBe(200);
  }
  await flush();
  return payment;
}

/** The sweeper runs at `minutes` after now (the deadline is 30 minutes). */
async function sweepAt(minutes) {
  const result = await orderExpiry.sweep({ now: new Date(Date.now() + minutes * MINUTE) });
  await flush();
  return result;
}

const status = async (groupBookingId) =>
  (await request(app).get(`/api/orders/group/${groupBookingId}/status`)).body.data;

/** Creates the ₹800 group of four and returns { orderId, groupBookingId, group }. */
async function newGroup(body = groupBody(), auth = AUTH) {
  const res = await createGroup(body, auth);
  expect(res.status).toBe(201);
  await flush();
  return {
    orderId: res.body.data.order.orderId,
    groupBookingId: res.body.data.groupBooking.groupBookingId,
    group: res.body.data.groupBooking,
  };
}

const capture = () => {
  const lines = [];
  const log = {
    lines,
    child: () => log,
    ...Object.fromEntries(
      ['trace', 'debug', 'info', 'warn', 'error', 'fatal'].map((level) => [
        level,
        (obj, msg) => lines.push({ level, ...(typeof obj === 'object' ? obj : {}), msg }),
      ]),
    ),
  };
  return log;
};

beforeEach(() => {
  const { db, rzp } = state;
  for (const m of [db.turfs, db.bookings, db.orders, db.history, db.deliveries]) m.clear();
  rzp.orders.length = 0;
  rzp.links.clear();
  rzp.failLinkAt = null;
  rzp.cancelled.length = 0;
  rzp.refundCalls.length = 0;
  rzp.refunds.clear();
  rzp.failRefund.clear();
  rzp.payments.clear();
  state.sent.length = 0;
  state.providerResult.whatsapp = null;
  state.providerResult.email = null;
  state.providerResult.push = null;
  state.pushed = [];
  state.dev = false;
  state.delivery = 'send';
  lifecycleSettings.refundRetryBackoffMs = [0, 0, 0, 0, 0];
  lifecycleSettings.staleRefundClaimMs = 2 * MINUTE;
  db.turfs.set(TURF_ID, {
    id: TURF_ID,
    name: 'Test Turf Arena',
    price: 400,
    active: true,
    sport: ['Football'],
    formats: ['7v7'],
    raw: { name: 'Test Turf Arena' },
  });
});

describe('creating a group booking', () => {
  it('4 members, ₹800: ₹200 each, 4 unique payment links, slot reserved, no order yet', async () => {
    const { orderId, groupBookingId, group } = await newGroup();

    expect(groupBookingId).toMatch(/^GRP[0-9A-F]{10}$/);
    expect(group).toMatchObject({
      totalAmount: 800,
      paidAmount: 0,
      pendingAmount: 800,
      bookingStatus: 'PENDING_PAYMENT',
      orderStatus: 'NOT_CREATED',
      slotStatus: 'RESERVED',
      sport: 'Football',
      format: '7v7',
      timeSlots: SLOTS,
    });
    expect(group.members.map((m) => [m.name, m.amount, m.paymentStatus])).toEqual([
      ['Rahul', 200, 'PENDING'],
      ['Amit', 200, 'PENDING'],
      ['Sagar', 200, 'PENDING'],
      ['Rohit', 200, 'PENDING'],
    ]);
    expect(group.members.reduce((sum, m) => sum + m.amount, 0)).toBe(group.totalAmount);
    // Expires 30 minutes after creation.
    const expiresIn = Date.parse(group.expiresAt) - Date.now();
    expect(expiresIn).toBeGreaterThan(29 * MINUTE);
    expect(expiresIn).toBeLessThanOrEqual(30 * MINUTE);

    // One Razorpay Payment Link per member: unique ids, URLs and references; notes identify
    // the group and the member; only the exact amount; expires at the deadline.
    const links = [...state.rzp.links.values()];
    expect(links).toHaveLength(4);
    expect(new Set(links.map((l) => l.id)).size).toBe(4);
    expect(new Set(links.map((l) => l.short_url)).size).toBe(4);
    expect(links.map((l) => l.reference_id)).toEqual(
      [1, 2, 3, 4].map((n) => `${groupBookingId}-${n}`),
    );
    expect(links[1]).toMatchObject({
      amount: 20000,
      notes: { kind: 'order', orderId, shareIndex: '1', groupBookingId, memberId: '2' },
      customer: { name: 'Amit', contact: '+919876543211', email: 'member2@gmail.com' },
      notify: false,
    });
    expect(links[0].expire_by).toBe(Math.floor(Date.parse(group.expiresAt) / 1000));
    expect(group.members[2].paymentLink).toEqual({
      id: links[2].id,
      url: links[2].short_url,
      status: 'created',
    });
    expect(state.rzp.orders).toEqual([]); // no Checkout orders for a link group

    // Temporarily reserved (pending holds), not booked; the organizer has no order yet.
    expect(holds().map((h) => h.timeSlot)).toEqual(SLOTS);
    expect(booked()).toEqual([]);
    const mine = await request(app).get('/api/orders').set(AUTH);
    expect(mine.body.data.orders).toEqual([]);
    expect(order(orderId)).toMatchObject({ status: 'pending_split', splitChannel: 'payment_link' });
  });

  it('sends every member their own link by WhatsApp and email (the specified texts)', async () => {
    const { orderId, groupBookingId } = await newGroup();
    const whatsapp = sentFor('group_payment_link').filter(([c]) => c === 'whatsapp');
    const emails = sentFor('group_payment_link').filter(([c]) => c === 'email');
    expect(whatsapp.map(([, , phone]) => phone)).toEqual(MEMBERS.map((m) => m.phone));
    expect(emails.map(([, , to]) => to)).toEqual(MEMBERS.map((m) => m.email));

    const rahulLink = linkOf(orderId, 0).short_url;
    expect(whatsapp[0][3].text).toBe(
      'Hi Rahul,\n\n' +
        'Your group is booking a turf for 2 PM - 3 PM, 3 PM - 4 PM.\n\n' +
        'Total Amount: ₹800\n' +
        'Your Share: ₹200\n\n' +
        `Complete your payment here:\n${rahulLink}\n\n` +
        'Payment Deadline: 30 Minutes.\n\n' +
        'The booking will be confirmed only when all members complete their payments.\n\n' +
        'Thank you!',
    );
    // Each member gets their own link, never someone else's.
    expect(whatsapp[3][3].text).toContain(linkOf(orderId, 3).short_url);
    expect(whatsapp[3][3].text).not.toContain(rahulLink);

    const mail = emails[1][3];
    expect(mail.subject).toBe('Complete Your Turf Booking Payment');
    for (const part of [
      groupBookingId,
      'Amit',
      'Test Turf Arena',
      'Sun, 14 Mar 2027',
      '2 PM - 3 PM, 3 PM - 4 PM',
      '₹800',
      '₹200',
      linkOf(orderId, 1).short_url,
      '30 Minutes',
    ]) {
      expect(mail.text).toContain(part);
    }
    // Recorded per member and channel.
    const details = await request(app).get(`/api/orders/group/${groupBookingId}`).set(AUTH);
    const deliveries = details.body.data.groupBooking.notifications.filter(
      (d) => d.event === 'group_payment_link',
    );
    // 4 members x WhatsApp, email and push.
    expect(deliveries).toHaveLength(12);
    expect(deliveries.every((d) => d.status === 'sent')).toBe(true);
    // The push carries the member's own pay link for the app to open.
    const pushes = state.pushed.filter((p) => p.event === 'group_payment_link');
    expect(pushes).toHaveLength(4);
    expect(pushes[1]).toMatchObject({
      title: 'Pay your share: ₹200',
      data: { screen: 'order', orderId, paymentUrl: linkOf(orderId, 1).short_url },
    });
  });

  it('does not pretend: an unconfigured provider is recorded as skipped, never sent', async () => {
    state.providerResult.whatsapp = { status: 'skipped', reason: 'HELLOTICK_API_KEY not set' };
    state.providerResult.email = { status: 'skipped', reason: 'SMTP not configured' };
    state.providerResult.push = { status: 'skipped', reason: 'no device' };
    const { groupBookingId } = await newGroup();
    const details = await request(app).get(`/api/orders/group/${groupBookingId}`).set(AUTH);
    const deliveries = details.body.data.groupBooking.notifications;
    expect(deliveries).toHaveLength(12);
    expect(deliveries.every((d) => d.status === 'skipped')).toBe(true);
    expect(deliveries.find((d) => d.channel === 'whatsapp').reason).toBe(
      'HELLOTICK_API_KEY not set',
    );
  });

  it('validates members: phones, emails, duplicates, count and amounts', async () => {
    const cases = [
      [{ members: MEMBERS.slice(0, 1) }, 'A group booking needs at least 2 members'],
      [
        { members: [MEMBERS[0], { ...MEMBERS[1], phone: '98765' }] },
        'Enter a valid 10-digit mobile number',
      ],
      [
        { members: [MEMBERS[0], { ...MEMBERS[1], email: 'not-an-email' }] },
        'Enter a valid email for every member',
      ],
      [
        { members: [MEMBERS[0], { ...MEMBERS[1], phone: `+91 ${MEMBERS[0].phone}` }] },
        'Each member needs a different phone number',
      ],
      [
        { members: [MEMBERS[0], { ...MEMBERS[1], email: 'MEMBER1@gmail.com' }] },
        'Each member needs a different email address',
      ],
      [
        { members: [{ ...MEMBERS[0], amount: 400 }, MEMBERS[1]] },
        'Give every member an amount, or none (equal shares)',
      ],
    ];
    for (const [overrides, message] of cases) {
      const res = await createGroup(groupBody(overrides));
      expect([res.status, res.body.error.message]).toEqual([400, message]);
    }
    const wrongSum = await createGroup(
      groupBody({ members: MEMBERS.map((m) => ({ ...m, amount: 175 })) }),
    );
    expect([wrongSum.status, wrongSum.body.error.message]).toEqual([
      400,
      'Member amounts add up to ₹700 but the booking total is ₹800',
    ]);
    expect(state.rzp.links.size).toBe(0);
    expect(state.db.orders.size).toBe(0);
    // Without turfId the booking comes from the organizer's cart.
    const noCart = await createGroup({ members: MEMBERS });
    expect([noCart.status, noCart.body.error.message]).toEqual([404, 'Your cart is empty']);

    // Custom amounts that add up exactly are used as given.
    const amounts = [350, 150, 150, 150];
    const { group } = await newGroup(
      groupBody({ members: MEMBERS.map((m, i) => ({ ...m, amount: amounts[i] })) }),
    );
    expect(group.members.map((m) => m.amount)).toEqual(amounts);
  });

  it('only one active reservation per slot; links are cancelled if the slot is taken', async () => {
    await newGroup();
    const res = await createGroup(groupBody(), OTHER);
    expect(res.status).toBe(409);
    expect(res.body.error.details.unavailableSlots).toEqual(SLOTS);
    // The second group's links were created first, then cancelled.
    expect(state.rzp.cancelled).toHaveLength(4);
    expect(state.db.orders.size).toBe(1);
  });

  it('a link that cannot be created fails the whole booking (no order, no hold)', async () => {
    state.rzp.failLinkAt = 2;
    const res = await createGroup();
    expect(res.status).toBe(502);
    expect(state.db.orders.size).toBe(0);
    expect(holds()).toEqual([]);
    expect(state.rzp.cancelled).toHaveLength(3); // the links that were created
  });
});

describe('payments and confirmation', () => {
  it('1 and 3 payments keep it pending; all 4 in time: one order, slots BOOKED, everyone told', async () => {
    const { orderId, groupBookingId } = await newGroup();

    await pay(orderId, 0);
    let s = await status(groupBookingId);
    expect(s).toMatchObject({
      paidAmount: 200,
      pendingAmount: 600,
      bookingStatus: 'PENDING_PAYMENT',
    });

    await pay(orderId, 1);
    await pay(orderId, 2);
    s = await status(groupBookingId);
    expect(s).toMatchObject({
      groupBookingId,
      totalAmount: 800,
      paidAmount: 600,
      pendingAmount: 200,
      bookingStatus: 'PENDING_PAYMENT',
      orderStatus: 'NOT_CREATED',
    });
    expect(s.members.map((m) => [m.name, m.amount, m.paymentStatus])).toEqual([
      ['Rahul', 200, 'SUCCESS'],
      ['Amit', 200, 'SUCCESS'],
      ['Sagar', 200, 'SUCCESS'],
      ['Rohit', 200, 'PENDING'],
    ]);
    expect(booked()).toEqual([]);
    expect(holds()).toHaveLength(2);

    await pay(orderId, 3);
    s = await status(groupBookingId);
    expect(s).toMatchObject({
      paidAmount: 800,
      pendingAmount: 0,
      bookingStatus: 'CONFIRMED',
      orderStatus: 'CREATED',
      slotStatus: 'BOOKED',
    });
    expect(s.members.every((m) => m.refundStatus === 'NOT_REQUIRED')).toBe(true);

    // Exactly one order, with the members' payments, turf, sport, format, date and slots.
    const o = order(orderId);
    expect(o).toMatchObject({ status: 'confirmed', open: false, sport: 'Football', format: '7v7' });
    expect(o.shares.map((sh) => sh.razorpayPaymentId).every(Boolean)).toBe(true);
    expect(o.razorpayPaymentIds).toHaveLength(4);
    expect(booked().map((b) => [b.timeSlot, b.orderId, b.splitGroupId])).toEqual(
      SLOTS.map((slot) => [slot, orderId, groupBookingId]),
    );
    expect(holds()).toEqual([]);
    const mine = await request(app).get('/api/orders').set(AUTH);
    expect(mine.body.data.orders.map((x) => x.orderId)).toEqual([orderId]);

    expect(
      sentFor('booking_confirmed')
        .map(([c, , to]) => `${c}:${to}`)
        .sort(),
    ).toEqual(MEMBERS.flatMap((m) => [`email:${m.email}`, `whatsapp:${m.phone}`]).sort());
    expect(state.rzp.refundCalls).toEqual([]);
    expect(state.rzp.cancelled).toEqual([]);
  });

  it('duplicate webhooks never duplicate a payment, an order or a refund', async () => {
    const { orderId } = await newGroup();
    const payment = await pay(orderId, 0, { eventId: 'evt_same' });
    // Same delivery again (deduplicated by event id), then payment.captured for the same
    // payment (a different event): recognised as already processed.
    const link = linkOf(orderId, 0);
    const again = await sendEvent(
      'payment_link.paid',
      { payment_link: { entity: link }, payment: { entity: payment } },
      'evt_same',
    );
    expect(again.status).toBe(200);
    await sendEvent('payment.captured', { payment: { entity: payment } });
    for (const i of [1, 2, 3]) await pay(orderId, i);
    for (const i of [1, 2, 3]) {
      const p = linkOf(orderId, i).payments[0];
      await sendEvent('payment.captured', {
        payment: {
          entity: {
            id: p.payment_id,
            amount: p.amount,
            status: 'captured',
            order_id: linkOf(orderId, i).order_id,
            notes: linkOf(orderId, i).notes,
          },
        },
      });
    }
    await flush();
    expect(order(orderId).status).toBe('confirmed');
    expect(booked()).toHaveLength(2);
    expect(state.rzp.refundCalls).toEqual([]);
    expect(sentFor('booking_confirmed')).toHaveLength(8);
  });

  it('a lost webhook: payments found with Razorpay at the deadline still confirm it', async () => {
    const { orderId, groupBookingId } = await newGroup();
    for (const i of [0, 1, 2, 3]) await pay(orderId, i, { webhook: false });
    expect(order(orderId).status).toBe('pending_split');
    await sweepAt(31);
    expect(order(orderId).status).toBe('confirmed');
    expect((await status(groupBookingId)).slotStatus).toBe('BOOKED');
  });

  it('rejects a webhook with a bad signature', async () => {
    const res = await request(app)
      .post('/api/payment/webhook')
      .set('Content-Type', 'application/json')
      .set('x-razorpay-signature', 'f'.repeat(64))
      .send(JSON.stringify({ event: 'payment_link.paid', payload: {} }));
    expect(res.status).toBe(400);
  });

  it('a payment of the wrong amount is refunded and does not count', async () => {
    const { orderId } = await newGroup();
    const link = linkOf(orderId, 0);
    await sendEvent('payment_link.paid', {
      payment_link: { entity: link },
      payment: {
        entity: {
          id: 'pay_WRONG',
          amount: 100,
          status: 'captured',
          order_id: 'order_X',
          notes: link.notes,
        },
      },
    });
    expect(order(orderId).shares[0].status).toBe('pending');
    expect(state.rzp.refundCalls.map((r) => r.paymentId)).toEqual(['pay_WRONG']);
  });
});

describe('the 30-minute deadline: all or nothing', () => {
  it('3 pay, 1 does not: cancelled, slot AVAILABLE, no order, ₹600 refunded, payers told', async () => {
    const { orderId, groupBookingId } = await newGroup();
    for (const i of [0, 1, 2]) await pay(orderId, i);

    await sweepAt(31);

    const o = order(orderId);
    expect(o.status).toBe('refund_initiated');
    expect(o.expiredAt).toBeTruthy();
    expect(o.confirmedAt).toBeNull();
    // Slot released immediately (holds removed), nothing booked: anyone can book it.
    expect(holds()).toEqual([]);
    expect(booked()).toEqual([]);
    // No order.
    const mine = await request(app).get('/api/orders').set(AUTH);
    expect(mine.body.data.orders).toEqual([]);
    // Rohit's unpaid link is cancelled; the paid ones are left alone.
    expect(state.rzp.cancelled).toEqual([o.shares[3].paymentLinkId]);
    expect(linkOf(orderId, 3).status).toBe('cancelled');

    // One refund per captured payment, the exact amount, through the Refund API.
    expect(state.rzp.refundCalls.map((r) => [r.paymentId, r.amountPaise, r.speed])).toEqual(
      [0, 1, 2].map((i) => [o.shares[i].razorpayPaymentId, 20000, 'optimum']),
    );
    for (const i of [0, 1, 2]) {
      expect(o.shares[i]).toMatchObject({
        refundId: `rfnd_${o.shares[i].razorpayPaymentId}_1`,
        refundStatus: 'initiated', // accepted by Razorpay, NOT processed
        refundAmountPaise: 20000,
        refundAttempts: 1,
      });
      expect(o.shares[i].refundInitiatedAt).toBeTruthy();
    }
    expect(o.shares[3]).toMatchObject({ status: 'expired', refundId: null, refundStatus: null });

    const s = await status(groupBookingId);
    expect(s).toMatchObject({
      bookingStatus: 'EXPIRED',
      orderStatus: 'NOT_CREATED',
      slotStatus: 'AVAILABLE',
      paidAmount: 600,
      refundInitiatedAmount: 600,
    });
    expect(s.members.map((m) => [m.name, m.paymentStatus, m.refundStatus])).toEqual([
      ['Rahul', 'SUCCESS', 'INITIATED'],
      ['Amit', 'SUCCESS', 'INITIATED'],
      ['Sagar', 'SUCCESS', 'INITIATED'],
      ['Rohit', 'PENDING', 'NOT_REQUIRED'],
    ]);

    // WhatsApp + email refund messages: the three who paid, nobody else.
    const refundMsgs = sentFor('group_refund_initiated');
    expect(refundMsgs.filter(([c]) => c === 'whatsapp').map(([, , p]) => p)).toEqual(
      MEMBERS.slice(0, 3).map((m) => m.phone),
    );
    expect(refundMsgs.filter(([c]) => c === 'email').map(([, , to]) => to)).toEqual(
      MEMBERS.slice(0, 3).map((m) => m.email),
    );
    const rahul = refundMsgs.find(([c, , p]) => c === 'whatsapp' && p === MEMBERS[0].phone)[3];
    expect(rahul.text).toBe(
      'Hi Rahul,\n\n' +
        'Unfortunately, your group turf booking could not be confirmed because one or more group members did not complete their payments within 30 minutes.\n\n' +
        'Your booking has been cancelled.\n\n' +
        'Your payment refund has been initiated.\n\n' +
        `Booking ID: ${groupBookingId}\n` +
        'Refund Amount: ₹200\n' +
        `Razorpay Refund ID: ${o.shares[0].refundId}\n\n` +
        'Refund Status: Processing\n\n' +
        "The amount will be credited according to your payment provider's refund processing timeline.\n\n" +
        'Thank you for your understanding.',
    );
    const mail = refundMsgs.find(([c, , to]) => c === 'email' && to === MEMBERS[1].email)[3];
    expect(mail.subject).toBe('Turf Booking Cancelled - Your Refund Has Been Initiated');
    for (const part of [
      'Amit',
      groupBookingId,
      'Test Turf Arena',
      'Sun, 14 Mar 2027',
      '2 PM - 3 PM, 3 PM - 4 PM',
      'Total booking amount: ₹800',
      'Reason: One or more members did not pay within 30 minutes',
      'You paid: ₹200',
      'Refund amount: ₹200',
      `Razorpay Refund ID: ${o.shares[1].refundId}`,
      'Refund status: Processing',
    ]) {
      expect(mail.text).toContain(part);
    }
    // Rohit (never paid) only hears that the booking was cancelled, no refund message.
    expect(
      sentFor('order_closed')
        .map(([, , to]) => to)
        .sort(),
    ).toEqual([MEMBERS[3].phone, MEMBERS[3].email].sort());

    // Refund API answers via webhook: PROCESSED only now; all done -> refunded.
    for (const i of [0, 1, 2]) {
      await sendEvent('refund.processed', {
        refund: {
          entity: {
            id: o.shares[i].refundId,
            payment_id: o.shares[i].razorpayPaymentId,
            amount: 20000,
            notes: { kind: 'order', orderId },
          },
        },
      });
    }
    const done = order(orderId);
    expect(done).toMatchObject({ status: 'refunded', open: false });
    expect(done.shares.slice(0, 3).every((sh) => sh.refundStatus === 'processed')).toBe(true);
    expect((await status(groupBookingId)).members.map((m) => m.refundStatus)).toEqual([
      'PROCESSED',
      'PROCESSED',
      'PROCESSED',
      'NOT_REQUIRED',
    ]);
  });

  it('nobody pays: cancelled, slot released, links cancelled, no refunds', async () => {
    const { orderId, groupBookingId } = await newGroup();
    await sweepAt(31);
    expect(order(orderId)).toMatchObject({ status: 'expired', open: false });
    expect(holds()).toEqual([]);
    expect(state.rzp.cancelled).toHaveLength(4);
    expect(state.rzp.refundCalls).toEqual([]);
    expect(sentFor('group_refund_initiated')).toEqual([]);
    const s = await status(groupBookingId);
    expect(s).toMatchObject({
      bookingStatus: 'EXPIRED',
      orderStatus: 'NOT_CREATED',
      slotStatus: 'AVAILABLE',
    });
    expect(s.members.every((m) => m.refundStatus === 'NOT_REQUIRED')).toBe(true);
  });

  it('nothing happens before the deadline; repeated timeouts never refund twice', async () => {
    const { orderId } = await newGroup();
    await pay(orderId, 0);
    await sweepAt(29);
    expect(order(orderId).status).toBe('pending_split');

    await sweepAt(31);
    await sweepAt(32);
    // The same timeout handled again directly (e.g. two server instances).
    await orderExpiry.process(
      await ordersRepository.findById(orderId),
      undefined,
      new Date(Date.now() + 33 * MINUTE),
    );
    await sweepAt(90);
    expect(state.rzp.refundCalls).toHaveLength(1);
    expect(sentFor('group_refund_initiated')).toHaveLength(2); // WhatsApp + email, once
  });

  it('the organizer cancels: links cancelled, slot released, payers refunded', async () => {
    const { orderId, groupBookingId } = await newGroup();
    await pay(orderId, 1);
    const res = await request(app)
      .post(`/api/orders/group/${groupBookingId}/cancel`)
      .set(AUTH)
      .send({ reason: 'match called off' });
    expect(res.status).toBe(200);
    expect(res.body.data.groupBooking).toMatchObject({
      bookingStatus: 'CANCELLED',
      slotStatus: 'AVAILABLE',
    });
    expect(holds()).toEqual([]);
    expect(state.rzp.cancelled).toHaveLength(3);
    expect(state.rzp.refundCalls.map((r) => r.paymentId)).toEqual([
      order(orderId).shares[1].razorpayPaymentId,
    ]);
    const amit = sentFor('group_refund_initiated').find(([c]) => c === 'whatsapp')[3];
    expect(amit.text).toContain('because the booking was cancelled by the organizer');
    // Someone else cannot cancel it.
    const other = await request(app).post(`/api/orders/group/${groupBookingId}/cancel`).set(OTHER);
    expect(other.status).toBe(404);
  });
});

describe('late payments', () => {
  it('after expiry: refunded, never reactivated, the new group that booked the slot is untouched', async () => {
    const first = await newGroup();
    for (const i of [0, 1, 2]) await pay(first.orderId, i);
    await sweepAt(31);
    expect(order(first.orderId).status).toBe('refund_initiated');

    // Another group books the released slot.
    const second = await newGroup(groupBody(), OTHER);
    expect(holds()).toHaveLength(2);

    // Rohit pays the old (cancelled) link anyway.
    const late = await pay(first.orderId, 3, { at: new Date(Date.now() + 32 * MINUTE) });
    const old = order(first.orderId);
    expect(old.status).toBe('refund_initiated');
    expect(old.confirmedAt).toBeNull();
    expect(state.rzp.refundCalls.map((r) => r.paymentId)).toContain(late.id);
    expect(old.shares[3]).toMatchObject({ status: 'captured', refundStatus: 'initiated' });
    const rohit = sentFor('group_refund_initiated').find(
      ([c, , p]) => c === 'whatsapp' && p === MEMBERS[3].phone,
    )[3];
    expect(rohit.text).toContain('your payment was received after the 30-minute payment deadline');

    // The new group's reservation and booking are unaffected.
    expect(holds().every((h) => h.orderId === second.orderId)).toBe(true);
    for (const i of [0, 1, 2, 3]) await pay(second.orderId, i);
    expect(order(second.orderId).status).toBe('confirmed');
    expect(booked().every((b) => b.orderId === second.orderId)).toBe(true);
    expect(order(first.orderId).status).not.toBe('confirmed');
  });

  it('paid after the deadline but before the sweeper ran: the group expires, all refunded', async () => {
    const { orderId } = await newGroup();
    for (const i of [0, 1, 2]) await pay(orderId, i);
    // Rohit's payment completes a minute after the deadline (it would have been the last one).
    await pay(orderId, 3, { at: new Date(Date.now() + 31 * MINUTE) });
    const o = order(orderId);
    expect(o.status).toBe('refund_initiated');
    expect(o.confirmedAt).toBeNull();
    expect(booked()).toEqual([]);
    expect(holds()).toEqual([]);
    expect(state.rzp.refundCalls).toHaveLength(4);
  });
});

describe('refund failures, retries, reconciliation and restarts', () => {
  it('a failed refund request is logged, kept and retried until it succeeds', async () => {
    const { orderId, groupBookingId } = await newGroup();
    await pay(orderId, 0);
    const paymentId = order(orderId).shares[0].razorpayPaymentId;
    state.rzp.failRefund.add(paymentId);

    await sweepAt(31);
    let o = order(orderId);
    // The booking is cancelled and the slot released even though the refund failed.
    expect(o.status).toBe('refund_initiated');
    expect(holds()).toEqual([]);
    expect(o.shares[0]).toMatchObject({
      refundStatus: 'failed',
      refundAttempts: 1,
      refundId: null,
    });
    expect(o.shares[0].refundError).toContain('Gateway timeout');
    expect(o.open).toBe(true); // the sweeper keeps working on it
    expect((await status(groupBookingId)).members[0].refundStatus).toBe('FAILED');
    expect(sentFor('group_refund_initiated')).toEqual([]); // nothing to announce yet

    state.rzp.failRefund.clear();
    await sweepAt(32);
    o = order(orderId);
    expect(o.shares[0]).toMatchObject({ refundStatus: 'initiated', refundAttempts: 2 });
    expect(state.rzp.refunds.get(paymentId)).toHaveLength(1);
    expect(sentFor('group_refund_initiated')).toHaveLength(2);
  });

  it('after the last automatic retry an admin sees it and can retry it', async () => {
    const { orderId } = await newGroup();
    await pay(orderId, 0);
    const paymentId = order(orderId).shares[0].razorpayPaymentId;
    state.rzp.failRefund.add(paymentId);
    for (let minute = 31; minute < 40; minute += 1) await sweepAt(minute);

    const o = order(orderId);
    expect(o.shares[0]).toMatchObject({ refundStatus: 'failed', refundAttempts: 5 });
    expect(o.open).toBe(false);
    expect(state.rzp.refundCalls).toHaveLength(5);

    const list = await request(app).get('/api/orders/admin/refunds?attention=true').set(ADMIN);
    expect(list.status).toBe(200);
    expect(list.body.data.needsAttention).toBe(1);
    expect(list.body.data.refunds[0]).toMatchObject({
      orderId,
      memberId: 1,
      paymentId,
      refundAmount: 200,
      refundStatus: 'FAILED',
      attempts: 5,
      needsAttention: true,
    });
    expect((await request(app).get('/api/orders/admin/refunds').set(AUTH)).status).toBe(403);

    state.rzp.failRefund.clear();
    const retry = await request(app).post(`/api/orders/admin/refunds/${orderId}/retry`).set(ADMIN);
    expect(retry.status).toBe(200);
    expect(retry.body.data.refunds[0]).toMatchObject({
      refundStatus: 'INITIATED',
      needsAttention: false,
    });
    expect(state.rzp.refunds.get(paymentId)).toHaveLength(1);
  });

  it('refund.failed from Razorpay: FAILED, then a new refund is requested (only one live refund)', async () => {
    const { orderId } = await newGroup();
    await pay(orderId, 0);
    await sweepAt(31);
    const share = order(orderId).shares[0];
    state.rzp.refunds.get(share.razorpayPaymentId)[0].status = 'failed';
    await sendEvent('refund.failed', {
      refund: { entity: { id: share.refundId, payment_id: share.razorpayPaymentId } },
    });
    expect(order(orderId).shares[0]).toMatchObject({
      refundStatus: 'failed',
      refundId: null,
      failedRefundIds: [share.refundId],
    });
    await sweepAt(32);
    expect(order(orderId).shares[0]).toMatchObject({
      refundStatus: 'initiated',
      refundId: `${share.refundId.slice(0, -2)}_2`,
    });
    expect(state.rzp.refundCalls).toHaveLength(2);
  });

  it('a lost refund webhook: the status is checked with Razorpay (PROCESSED only when it says so)', async () => {
    const { orderId, groupBookingId } = await newGroup();
    await pay(orderId, 0);
    await sweepAt(31);
    const share = order(orderId).shares[0];
    // Still pending at Razorpay: stays INITIATED.
    await sweepAt(31 + 31);
    expect(order(orderId).shares[0].refundStatus).toBe('initiated');
    // Razorpay completes it; no webhook arrives.
    state.rzp.refunds.get(share.razorpayPaymentId)[0].status = 'processed';
    await sweepAt(31 + 62);
    expect(order(orderId)).toMatchObject({ status: 'refunded', open: false });
    expect((await status(groupBookingId)).members[0].refundStatus).toBe('PROCESSED');
  });

  it('server restart mid-refund: the refund Razorpay already has is adopted, never repeated', async () => {
    const { orderId } = await newGroup();
    await pay(orderId, 0);
    await pay(orderId, 1);
    // The deadline passed while the server was down; on restart the sweeper finds it in the
    // database (open: true).
    expect(order(orderId).open).toBe(true);
    // Simulate a crash right after Razorpay accepted member 1's refund: the claim is
    // stale and the refund id was never saved.
    const stored = order(orderId);
    const p1 = stored.shares[1].razorpayPaymentId;
    state.rzp.refunds.set(p1, [{ id: 'rfnd_before_crash', amount: 20000, status: 'pending' }]);
    stored.shares[1] = {
      ...stored.shares[1],
      refundStatus: 'pending',
      refundClaimedAt: new Date(Date.now() - 10 * MINUTE).toISOString(),
    };
    stored.status = 'refund_initiated';
    stored.expiredAt = new Date().toISOString();
    state.db.bookings.set(TURF_ID, []);

    await sweepAt(31);
    const o = order(orderId);
    expect(o.shares[1]).toMatchObject({ refundId: 'rfnd_before_crash', refundStatus: 'initiated' });
    expect(state.rzp.refundCalls.map((r) => r.paymentId)).toEqual([o.shares[0].razorpayPaymentId]);
  });

  it('a refund being sent by another run is not sent again', async () => {
    const { orderId } = await newGroup();
    await pay(orderId, 0);
    const stored = order(orderId);
    stored.status = 'refund_initiated';
    stored.expiredAt = new Date().toISOString();
    stored.shares[0] = {
      ...stored.shares[0],
      refundStatus: 'pending',
      refundClaimedAt: new Date().toISOString(),
    };
    await orderExpiry.sweep();
    expect(state.rzp.refundCalls).toEqual([]);
  });
});

describe('group details, refunds API and logs', () => {
  it('refund status per member for the organizer', async () => {
    const { orderId, groupBookingId } = await newGroup();
    await pay(orderId, 0);
    await pay(orderId, 2);
    await sweepAt(31);
    const res = await request(app).get(`/api/orders/group/${groupBookingId}/refunds`).set(AUTH);
    expect(res.status).toBe(200);
    const o = order(orderId);
    expect(res.body.data).toMatchObject({
      groupBookingId,
      bookingStatus: 'EXPIRED',
      totalRefund: 400,
      initiatedAmount: 400,
      processedAmount: 0,
    });
    expect(res.body.data.members[0]).toMatchObject({
      memberId: 1,
      name: 'Rahul',
      paymentStatus: 'SUCCESS',
      refundStatus: 'INITIATED',
      refundId: o.shares[0].refundId,
      paymentId: o.shares[0].razorpayPaymentId,
      amount: 200,
      refundAmount: 200,
      attempts: 1,
      needsAttention: false,
    });
    expect(res.body.data.members[0].initiatedAt).toBeTruthy();
    expect(res.body.data.members[1]).toMatchObject({
      refundStatus: 'NOT_REQUIRED',
      amount: 200,
      refundAmount: null,
    });
    const other = await request(app).get(`/api/orders/group/${groupBookingId}/refunds`).set(OTHER);
    expect(other.status).toBe(404);
  });

  it('logs: personal details and payment URLs only in development', async () => {
    const quiet = capture();
    const created = await ordersService.createGroup(UID, groupBody(), quiet);
    const json = JSON.stringify(quiet.lines);
    for (const m of MEMBERS) {
      expect(json).not.toContain(m.phone);
      expect(json).not.toContain(m.email);
    }
    expect(json).not.toContain('https://rzp.io');
    expect(json).not.toContain('unit-key-secret');
    expect(quiet.lines.filter((l) => l.msg === 'Group payment link generated')).toHaveLength(4);

    // Development: the GROUP SPLIT PAYMENT block per member.
    state.dev = true;
    state.db.orders.clear();
    state.db.bookings.clear();
    const loud = capture();
    const dev = await ordersService.createGroup(UID, groupBody(), loud);
    const blocks = loud.lines.filter((l) => l.msg === 'GROUP SPLIT PAYMENT (development log)');
    expect(blocks).toHaveLength(4);
    const rahulLink = dev.groupBooking.members[0].paymentLink;
    expect(blocks[0].details).toBe(
      [
        '========== GROUP SPLIT PAYMENT ==========',
        '',
        `Group Booking ID: ${dev.groupBooking.groupBookingId}`,
        '',
        'Member Name: Rahul',
        'Phone: 9876543210',
        'Email: member1@gmail.com',
        '',
        'Individual Amount: ₹200',
        '',
        `Razorpay Payment Link ID: ${rahulLink.id}`,
        `Razorpay Payment URL: ${rahulLink.url}`,
        '',
        'Payment Status: PENDING',
        '',
        '=========================================',
      ].join('\n'),
    );
    expect(created.groupBooking.groupBookingId).not.toBe(dev.groupBooking.groupBookingId);

    // The cancellation block, with every refund.
    const orderId = dev.order.orderId;
    for (const i of [0, 1, 2]) await pay(orderId, i);
    const sweepLog = capture();
    await orderExpiry.sweep({ log: sweepLog, now: new Date(Date.now() + 31 * MINUTE) });
    const cancelled = sweepLog.lines.find(
      (l) => l.msg === 'GROUP BOOKING CANCELLED (development log)',
    );
    const o = order(orderId);
    for (const line of [
      `Group Booking ID: ${dev.groupBooking.groupBookingId}`,
      'Reason: One or more members failed to pay',
      'Deadline: 30 Minutes Expired',
      'Total Booking Amount: ₹800',
      'Total Collected: ₹600',
      'Order Status: NOT CREATED',
      'Slot Status: AVAILABLE',
      '---------- AUTOMATIC REFUNDS ----------',
      `Member: Rahul\nPayment Amount: ₹200\nPayment Status: SUCCESS\nRefund Status: INITIATED\nRazorpay Refund ID: ${o.shares[0].refundId}`,
      'Member: Rohit\nPayment Amount: ₹200\nPayment Status: PENDING\nRefund Status: NOT_REQUIRED',
      'Total Refund Initiated: ₹600',
    ]) {
      expect(cancelled.details).toContain(line);
    }
    expect(sweepLog.lines.some((l) => l.msg === 'Slot released')).toBe(true);
    expect(sweepLog.lines.filter((l) => l.msg === 'Refund initiated')).toHaveLength(3);
  });

  it('SPLIT_PAYMENT_DELIVERY=log: nothing is sent, member details and URLs are logged', async () => {
    state.delivery = 'log';
    state.dev = true;
    const log = capture();
    const { order: created, groupBooking } = await ordersService.createGroup(UID, groupBody(), log);
    const orderId = created.orderId;
    expect(state.sent).toEqual([]);
    const lines = log.lines.filter((l) => l.msg.startsWith('Group payment link NOT SENT'));
    expect(lines).toHaveLength(4);
    expect(lines[1]).toMatchObject({
      groupBookingId: groupBooking.groupBookingId,
      memberIndex: 1,
      memberName: 'Amit',
      phone: MEMBERS[1].phone,
      email: MEMBERS[1].email,
      amountPaise: 20000,
      paymentLinkId: linkOf(orderId, 1).id,
      paymentUrl: linkOf(orderId, 1).short_url,
    });

    // Refund notices are logged for the payers only, never sent.
    for (const i of [0, 1]) await pay(orderId, i);
    const sweepLog = capture();
    await orderExpiry.sweep({ log: sweepLog, now: new Date(Date.now() + 31 * MINUTE) });
    expect(state.sent).toEqual([]);
    const refunds = sweepLog.lines.filter((l) => l.msg.startsWith('Group refund notice NOT SENT'));
    expect(refunds.map((l) => l.memberIndex)).toEqual([0, 1]);
    expect(refunds[0]).toMatchObject({ refundStatus: 'initiated', amountPaise: 20000 });
    expect(refunds[0].refundId).toBeTruthy();

    // Outside development: masked contact details and no payment URL.
    state.dev = false;
    state.db.orders.clear();
    state.db.bookings.clear();
    const quiet = capture();
    await ordersService.createGroup(UID, groupBody(), quiet);
    const masked = quiet.lines.filter((l) => l.msg.startsWith('Group payment link NOT SENT'));
    expect(masked).toHaveLength(4);
    const json = JSON.stringify(masked);
    expect(json).not.toContain('https://rzp.io');
    for (const m of MEMBERS) {
      expect(json).not.toContain(m.phone);
      expect(json).not.toContain(m.email);
    }
    expect(state.sent).toEqual([]);
  });
});
