/**
 * Orders API, offline: POST /api/orders from the cart (FULL and SPLIT), the Razorpay
 * webhooks (payment.authorized / captured / failed, refund.processed), status reads that ask
 * Razorpay when the webhook is late (there is no verify call), cancel (asks Razorpay first)
 * with status-guarded refunds, and the BOOKING_HOLD_MINUTES expiry. Repositories are in memory
 * and the Razorpay client is a fake: no Firebase, no network.
 *
 * Sequence per flow: seed cart -> POST /orders -> webhooks / status reads -> assert order, slots,
 * points, coupon and Razorpay calls.
 */
import { createHmac } from 'node:crypto';

import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => {
  process.env.RAZORPAY_KEY_SECRET = 'unit-key-secret';
  process.env.RAZORPAY_WEBHOOK_SECRET = 'unit-webhook-secret';
  const db = {
    turfs: new Map(),
    bookings: new Map(), // turfId -> raw booking maps
    carts: new Map(),
    accounts: new Map(), // uid -> { balance, holds }
    history: new Map(), // id -> entry
    coupons: new Map(),
    redemptions: new Map(), // ref -> redemption
    orders: new Map(),
  };
  // payments: what Razorpay reports per payment id (fetchPayment) and per Razorpay order
  // (fetchOrderPayments). Unknown payment ids are reported as captured.
  const rzp = {
    orders: [],
    captures: [],
    refunds: [],
    failCapture: new Set(),
    failFetch: false, // fetchOrderPayments throws (Razorpay unreachable)
    payments: new Map(), // paymentId -> { id, order_id, status, amount }
    links: new Map(), // payment link id -> Razorpay payment link entity (teammates)
    cancelledLinks: [],
    failLink: false, // createPaymentLink throws
    seq: 0,
  };
  const fakeAuth = {
    async verifyIdToken(token) {
      const match = /^test:(user|owner|admin):(.+)$/.exec(token);
      if (!match) throw Object.assign(new Error('bad'), { code: 'auth/argument-error' });
      return {
        uid: match[2],
        ...(match[1] === 'owner' && { role: 'owner' }),
        ...(match[1] === 'admin' && { admin: true }),
      };
    },
  };
  const notified = []; // order notification events fired (dispatcher mocked)
  return { db, rzp, fakeAuth, notified, seq: { order: 0 } };
});

vi.mock('#src/infrastructure/firebase.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getAdminAuth: () => state.fakeAuth,
  // A transaction runs its callback once; the repositories below are in memory.
  getDb: () => ({ runTransaction: (work) => work({}) }),
}));

vi.mock('#src/modules/payments/gateways/razorpay.api.js', async (importOriginal) => {
  const original = await importOriginal();
  return {
    ...original,
    razorpayApi: {
      ...original.razorpayApi,
      keyId: () => 'rzp_test_unit',
      async createOrder({ amountPaise, notes, capture }) {
        const id = `order_RZP${++state.rzp.seq}`;
        state.rzp.orders.push({ id, amountPaise, notes, capture });
        return { id, amount: amountPaise, currency: 'INR' };
      },
      async capturePayment(paymentId, amountPaise) {
        state.rzp.captures.push({ paymentId, amountPaise });
        if (state.rzp.failCapture.has(paymentId)) throw new Error('Gateway timeout');
        const known = state.rzp.payments.get(paymentId);
        if (known) known.status = 'captured';
        return { status: 'captured', alreadyCaptured: false };
      },
      async createRefund(paymentId, { amount, speed, notes }) {
        state.rzp.refunds.push({ paymentId, amountPaise: amount, speed, notes });
        return { id: `rfnd_${paymentId}`, payment_id: paymentId, amount, status: 'pending', notes };
      },
      // Split 'n Pay teammates pay through their own Razorpay Payment Link.
      async createPaymentLink(link) {
        if (state.rzp.failLink) throw new Error('Razorpay: service unavailable');
        const n = ++state.rzp.seq;
        const entity = {
          id: `plink_T${n}`,
          short_url: `https://rzp.io/i/t${n}`,
          status: 'created',
          amount: link.amountPaise,
          reference_id: link.referenceId,
          notes: link.notes,
          customer: link.customer,
          order_id: null,
          payments: null,
        };
        state.rzp.links.set(entity.id, entity);
        return structuredClone(entity);
      },
      fetchPaymentLink: async (id) => structuredClone(state.rzp.links.get(id)),
      async cancelPaymentLink(id) {
        const link = state.rzp.links.get(id);
        if (['paid', 'cancelled', 'expired'].includes(link.status)) return { status: link.status };
        link.status = 'cancelled';
        state.rzp.cancelledLinks.push(id);
        return { status: 'cancelled' };
      },
      fetchOrder: async () => ({ notes: {} }),
      fetchPayment: async (id) => state.rzp.payments.get(id) ?? { id, status: 'captured' },
      fetchOrderPayments: async (orderId) => {
        if (state.rzp.failFetch) throw new Error('Razorpay unreachable');
        return [...state.rzp.payments.values()].filter((p) => p.order_id === orderId);
      },
      // Refunds already made on a payment (refundShares checks before refunding).
      fetchPaymentRefunds: async (paymentId) =>
        state.rzp.refunds
          .filter((r) => r.paymentId === paymentId)
          .map((r) => ({ id: `rfnd_${r.paymentId}`, amount: r.amountPaise, status: 'pending' })),
    },
  };
});

vi.mock('#src/modules/notifications/booking-notifications.js', () => ({
  bookingNotifications: { bookingConfirmed: async () => {}, refunded: async () => {} },
}));

vi.mock('#src/modules/notifications/order-notifications.js', () => ({
  orderNotifications: {
    splitCreated: async (order) => state.notified.push(['split_created', order.id]),
    confirmed: async (order) => state.notified.push(['confirmed', order.id]),
    closed: async (order, { expired }) =>
      state.notified.push([expired ? 'expired' : 'cancelled', order.id]),
    latePayment: async (order, shareIndex) =>
      state.notified.push([`late_refund_${shareIndex}`, order.id]),
    // A Payment Link payer's refund notice (WhatsApp + email).
    groupRefund: async (order, share) =>
      state.notified.push([`link_refund_${share.index}`, order.id]),
    // Push only; kept apart so the WhatsApp / email event lists above stay as they were.
    sharePaid: async (order, shareIndex) => (state.pushes ??= []).push(['share_paid', shareIndex]),
    ownerBooked: async (order) => (state.pushes ??= []).push(['owner_booked', order.id]),
  },
}));

vi.mock('#src/modules/notifications/notification-deliveries.repository.js', () => ({
  notificationDeliveriesRepository: { listByOrder: async () => [] },
}));

vi.mock('#src/modules/turfs/turfs.repository.js', () => ({
  turfsRepository: {
    findById: async (id) => state.db.turfs.get(id) ?? null,
    list: async () => [...state.db.turfs.values()],
    listByOwner: async (ownerId) =>
      [...state.db.turfs.values()].filter((t) => t.ownerId === ownerId),
  },
}));

vi.mock('#src/modules/bookings/bookings.repository.js', async () => {
  const { normalizeBooking, isActiveBlocking } =
    await import('#src/modules/bookings/booking.model.js');
  const { isOnSlotDate, toSlotDate } = await import('#src/modules/bookings/booking-date.js');
  const stored = (turfId) => state.db.bookings.get(turfId) ?? [];
  return {
    bookingsRepository: {
      listByTurf: async (turfId) => stored(turfId).map((raw) => normalizeBooking(raw, turfId)),
      // Same filter as the real repository (the public availability API reads this).
      listByTurfAndDate: async (turfId, date, { blockingOnly = false } = {}) =>
        stored(turfId)
          .map((raw) => normalizeBooking(raw, turfId))
          .filter(
            (b) =>
              isOnSlotDate(b.monthSlot, toSlotDate(date)) && (!blockingOnly || isActiveBlocking(b)),
          ),
      listAll: async () =>
        [...state.db.bookings].flatMap(([turfId, list]) =>
          list.map((raw) => normalizeBooking(raw, turfId)),
        ),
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

vi.mock('#src/modules/cart/carts.repository.js', async () => {
  const { normalizeCart } = await import('#src/modules/cart/cart.model.js');
  const { toEntity } = await import('#src/core/db/entity.js');
  const repo = {
    findByUser: async (uid) =>
      state.db.carts.has(uid) ? toEntity(uid, state.db.carts.get(uid), normalizeCart) : null,
    save: async (uid, data) => state.db.carts.set(uid, data),
    delete: async (uid) => state.db.carts.delete(uid),
    deleteIfFor: async (uid, { turfId, monthSlot }) => {
      const cart = state.db.carts.get(uid);
      if (cart?.turfId === turfId && cart.monthSlot === monthSlot) state.db.carts.delete(uid);
    },
    keepUntil: async (uid, { turfId, monthSlot }, until) => {
      const cart = state.db.carts.get(uid);
      if (cart?.turfId !== turfId || cart.monthSlot !== monthSlot) return;
      if (Date.parse(cart.expiresAt) < until.getTime()) cart.expiresAt = until.toISOString();
    },
  };
  return { cartsRepository: repo };
});

vi.mock('#src/modules/loyalty/loyalty.repository.js', async () => {
  const { normalizeLoyaltyHistory } = await import('#src/modules/loyalty/loyalty.model.js');
  const { toEntity } = await import('#src/core/db/entity.js');
  const account = (uid) => state.db.accounts.get(uid) ?? { balance: 0, holds: {} };
  return {
    loyaltyRepository: {
      getAccount: async (uid) => ({
        exists: state.db.accounts.has(uid),
        ...structuredClone(account(uid)),
      }),
      saveAccount: async (uid, { balance, holds }) =>
        state.db.accounts.set(uid, { balance, holds }),
      setHolds: async (uid, holds) => state.db.accounts.set(uid, { ...account(uid), holds }),
      findHistoryEntry: async (id) =>
        state.db.history.has(id)
          ? toEntity(id, state.db.history.get(id), normalizeLoyaltyHistory)
          : null,
      addHistory: async (entry, { id }) => state.db.history.set(id, entry),
    },
  };
});

vi.mock('#src/modules/coupons/coupons.repository.js', async () => {
  const { normalizeCoupon, normalizeCouponCode } =
    await import('#src/modules/coupons/coupon.model.js');
  const { toEntity } = await import('#src/core/db/entity.js');
  return {
    couponsRepository: {
      findByCode: async (code) => {
        const id = normalizeCouponCode(code);
        const raw = state.db.coupons.get(id);
        return raw ? toEntity(id, structuredClone(raw), normalizeCoupon) : null;
      },
      countRedemptions: async (code, uid) =>
        [...state.db.redemptions.values()].filter((r) => r.code === code && r.userUid === uid)
          .length,
      setHolds: async (code, holds) => {
        state.db.coupons.get(code).holds = holds;
      },
      redeem: async (code, { holds, redemption }) => {
        const coupon = state.db.coupons.get(code);
        coupon.holds = holds;
        coupon.usedCount = (coupon.usedCount ?? 0) + 1;
        state.db.redemptions.set(redemption.ref, { code, ...redemption });
      },
      unredeem: async (code, ref) => {
        state.db.coupons.get(code).usedCount -= 1;
        state.db.redemptions.delete(ref);
      },
    },
  };
});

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
    findById: async (uid) => ({
      id: uid,
      name: 'Profile Name',
      email: 'p@example.com',
      phone: '+919000000009',
    }),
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
const { splitSharesPaise } = await import('#src/modules/payments/pricing.js');
const { lifecycleSettings } = await import('#src/modules/orders/order-lifecycle.js');
const { orderExpiry } = await import('#src/modules/orders/order-expiry.js');
const { resetGatewaySync } = await import('#src/modules/orders/orders.service.js');
const { ledgerEntries, resetPaymentEvents } = await import('./fixtures/payment-platform-memory.js');

lifecycleSettings.captureRetryDelaysMs = [0, 0, 0];

const app = createApp();
const UID = 'testUserUid0000000000001';
const AUTH = { Authorization: `Bearer test:user:${UID}` };
const TURF_ID = 'testTurfId00000000000001';
const later = (min) => new Date(Date.now() + min * 60_000).toISOString();
const hmac = (secret, payload) => createHmac('sha256', secret).update(payload).digest('hex');

const USER_DETAILS = { fullName: 'Test User', email: 'test.user@example.com', phone: '9000000001' };
const TEAMMATE = { name: 'Test Friend', phone: '9000000002', email: 'friend@example.com' };

function seedCart(overrides = {}) {
  const now = new Date().toISOString();
  state.db.carts.set(UID, {
    userUid: UID,
    turfId: TURF_ID,
    turfName: 'Test Turf Alpha',
    sport: 'Football',
    format: '7v7',
    bookingDate: '2027-03-14',
    daySlot: 'Sunday',
    monthSlot: '14 Mar',
    timeSlots: ['9 AM - 10 AM', '10 AM - 11 AM'],
    couponCode: null,
    pointsToUse: null,
    redeemPoints: false,
    createdAt: now,
    updatedAt: now,
    expiresAt: later(30),
    ...overrides,
  });
}

const createOrder = (body) => request(app).post('/api/orders').set(AUTH).send(body);
const fullBody = { cartId: UID, paymentMode: 'FULL', userDetails: USER_DETAILS };
const splitBody = {
  cartId: UID,
  paymentMode: 'SPLIT',
  userDetails: USER_DETAILS,
  splitCount: 2,
  participants: [TEAMMATE],
};

/** Sends a webhook signed like Razorpay does. */
function webhook(event, entity, eventId = `evt_${Math.random().toString(36).slice(2)}`) {
  const payload = event.startsWith('refund.')
    ? { refund: { entity } }
    : { payment: { entity: { notes: {}, ...entity } } };
  const body = JSON.stringify({ event, payload });
  return request(app)
    .post('/api/payment/webhook')
    .set('Content-Type', 'application/json')
    .set('x-razorpay-signature', hmac('unit-webhook-secret', body))
    .set('x-razorpay-event-id', eventId)
    .send(body);
}

const order = (id) => state.db.orders.get(id);

/**
 * A teammate pays their Razorpay Payment Link: Razorpay captures it and sends
 * payment_link.paid (`webhook: false`: paid, but the webhook never arrives).
 * @returns {Promise<string>} the payment id
 */
async function payLink(orderId, index, { at = new Date(), webhook: send = true } = {}) {
  const link = state.rzp.links.get(order(orderId).shares[index].paymentLinkId);
  const paymentId = `pay_link${index}_${++state.rzp.seq}`;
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
    },
  ];
  state.rzp.payments.set(paymentId, { ...payment });
  if (send) {
    const body = JSON.stringify({
      event: 'payment_link.paid',
      payload: { payment_link: { entity: structuredClone(link) }, payment: { entity: payment } },
    });
    const res = await request(app)
      .post('/api/payment/webhook')
      .set('Content-Type', 'application/json')
      .set('x-razorpay-signature', hmac('unit-webhook-secret', body))
      .set('x-razorpay-event-id', `evt_${paymentId}`)
      .send(body);
    expect(res.status).toBe(200);
  }
  await flush();
  return paymentId;
}
/** What Razorpay reports for a payment that is authorized (not captured) on a share's order. */
const authorizedAtRazorpay = (id, share) =>
  state.rzp.payments.set(id, {
    id,
    order_id: share.razorpayOrderId,
    status: 'authorized',
    amount: share.amountPaise,
  });
const flush = () => new Promise((resolve) => setImmediate(resolve));
const events = async (id) => {
  await flush();
  return state.notified.filter(([, orderId]) => orderId === id).map(([event]) => event);
};
const holds = () => (state.db.bookings.get(TURF_ID) ?? []).filter((b) => b.status === 'pending');
const confirmedBookings = () =>
  (state.db.bookings.get(TURF_ID) ?? []).filter((b) => b.status === 'confirmed');

beforeEach(() => {
  resetPaymentEvents();
  resetGatewaySync();
  const { db, rzp } = state;
  for (const m of [
    db.turfs,
    db.bookings,
    db.carts,
    db.accounts,
    db.history,
    db.coupons,
    db.redemptions,
    db.orders,
  ])
    m.clear();
  state.notified.length = 0;
  state.pushes = [];
  rzp.orders.length = 0;
  rzp.captures.length = 0;
  rzp.refunds.length = 0;
  rzp.failCapture.clear();
  rzp.failFetch = false;
  rzp.payments.clear();
  rzp.links.clear();
  rzp.cancelledLinks.length = 0;
  rzp.failLink = false;
  db.turfs.set(TURF_ID, {
    id: TURF_ID,
    name: 'Test Turf Alpha',
    price: 800,
    active: true,
    ownerId: 'testOwnerUid000000000001',
    raw: { name: 'Test Turf Alpha' },
  });
  db.accounts.set(UID, { balance: 300, holds: {} });
  db.coupons.set('FLAT100', {
    code: 'FLAT100',
    type: 'flat',
    value: 100,
    active: true,
    perUserLimit: 0,
    usedCount: 0,
    holds: {},
  });
});

describe('splitSharesPaise', () => {
  it('splits to the paisa; the organizer pays the remainder', () => {
    expect(splitSharesPaise(111700, 2)).toEqual([55900, 55800]);
    expect(splitSharesPaise(111650, 2)).toEqual([55850, 55800]);
    expect(splitSharesPaise(100000, 3)).toEqual([33400, 33300, 33300]);
    expect(splitSharesPaise(161200, 4).reduce((a, b) => a + b)).toBe(161200);
  });
});

describe('POST /api/orders validation', () => {
  it('needs a cart, the caller own cart and valid split participants', async () => {
    let res = await createOrder(fullBody);
    expect([res.status, res.body.error.message]).toEqual([404, 'Your cart is empty']);

    seedCart();
    res = await createOrder({ ...fullBody, cartId: 'someone-else' });
    expect(res.status).toBe(403);

    res = await createOrder({ ...splitBody, participants: [] });
    expect([res.status, res.body.error.message]).toEqual([
      400,
      'Add 1 teammate(s) for a split between 2',
    ]);
    res = await createOrder({ ...splitBody, participants: [{ ...TEAMMATE, phone: '9000000001' }] });
    expect(res.body.error.message).toBe('Each person in the split needs a different phone number');
    res = await createOrder({ ...fullBody, splitCount: 2 });
    expect(res.status).toBe(400);
    res = await createOrder({ ...fullBody, paymentMode: 'CASH' });
    expect(res.body.error.message).toBe('paymentMode must be FULL or SPLIT');
    expect(state.rzp.orders).toEqual([]);
  });

  it('a repeat of the same FULL checkout returns the same order; a changed one replaces it', async () => {
    seedCart();
    const first = await createOrder(fullBody);
    expect(first.status).toBe(201);
    const orderId = first.body.data.order.orderId;

    // Double tap / retry: same order, same Razorpay order, one hold per slot.
    const second = await createOrder(fullBody);
    expect(second.status).toBe(201);
    expect(second.body.data).toMatchObject({
      resumed: true,
      order: { orderId },
      checkout: {
        razorpayOrderId: first.body.data.checkout.razorpayOrderId,
        amount: first.body.data.checkout.amount,
      },
    });
    expect(state.rzp.orders).toHaveLength(1);
    expect(holds()).toHaveLength(2);

    // Two taps at the same moment: the one that lost the race gets the same order too.
    const [a, b] = await Promise.all([createOrder(fullBody), createOrder(fullBody)]);
    expect([a.body.data.order.orderId, b.body.data.order.orderId]).toEqual([orderId, orderId]);

    // Points added in the cart: a different checkout. Razorpay says the old one is unpaid,
    // so it is cancelled and its holds are replaced by the new order's.
    seedCart({ pointsToUse: 100 });
    const third = await createOrder(fullBody);
    expect(third.status).toBe(201);
    expect(third.body.data.resumed).toBeUndefined();
    expect(order(orderId)).toMatchObject({ status: 'cancelled' });
    expect(holds().map((h) => h.orderId)).toEqual([
      third.body.data.order.orderId,
      third.body.data.order.orderId,
    ]);

    // Razorpay unreachable: the unpaid order is not cancelled blindly.
    seedCart({ pointsToUse: 50 });
    state.rzp.failFetch = true;
    const fourth = await createOrder(fullBody);
    expect(fourth.status).toBe(502);
    expect(order(third.body.data.order.orderId).status).toBe('pending_payment');
  });

  it('another player cannot pay for slots held by an unpaid order', async () => {
    seedCart();
    await createOrder(fullBody);
    const other = 'testUserUid0000000000002';
    state.db.carts.set(other, { ...state.db.carts.get(UID), userUid: other });
    const res = await request(app)
      .post('/api/orders')
      .set({ Authorization: `Bearer test:user:${other}` })
      .send({ ...fullBody, cartId: other });
    expect(res.status).toBe(409);
    expect(res.body.error.details.unavailableSlots).toEqual(['9 AM - 10 AM', '10 AM - 11 AM']);
  });
});

describe('FULL: auto-capture, deferred points / coupon', () => {
  it('holds the slots, reserves the discount, and settles only on payment.captured', async () => {
    seedCart({ couponCode: 'FLAT100', pointsToUse: 300 });
    const res = await createOrder({ ...fullBody, ...USER_DETAILS, userDetails: undefined });
    expect(res.status).toBe(201);
    const { order: created, checkout } = res.body.data;
    // 1600 - 100 coupon - 150 (300 points) + 12 platform fee
    expect(created).toMatchObject({
      status: 'pending_payment',
      paymentMode: 'FULL',
      amount: 1362,
      pricing: { subtotal: 1600, couponDiscount: 100, loyaltyDiscount: 150, platformFee: 12 },
      discountsSettled: false,
    });
    expect(checkout).toMatchObject({ amount: 136200, currency: 'INR', keyId: 'rzp_test_unit' });
    expect(state.rzp.orders).toEqual([
      expect.objectContaining({ amountPaise: 136200, capture: 'automatic' }),
    ]);

    // FULL: the slots are held while the player pays, discount reserved, nothing deducted.
    expect(holds()).toHaveLength(2);
    const orderId = created.orderId;
    expect(state.db.accounts.get(UID).balance).toBe(300);
    expect(state.db.accounts.get(UID).holds[`order_${orderId}`].points).toBe(300);
    expect(state.db.coupons.get('FLAT100').usedCount).toBe(0);

    const payment = { id: 'pay_FULL1', order_id: checkout.razorpayOrderId, amount: 136200 };
    expect((await webhook('payment.authorized', payment)).status).toBe(200);
    expect(order(orderId).status).toBe('pending_payment');
    expect(state.db.accounts.get(UID).balance).toBe(300);

    const captured = await webhook('payment.captured', payment, 'evt_cap_1');
    expect(captured.body).toEqual({ status: 'event_received' });
    expect(order(orderId)).toMatchObject({ status: 'confirmed', open: false });
    expect(confirmedBookings()).toHaveLength(2);
    expect(holds()).toHaveLength(0);
    // 300 redeemed, 2 slots x 25 credited
    expect(state.db.accounts.get(UID)).toEqual({ balance: 50, holds: {} });
    expect(state.db.coupons.get('FLAT100').usedCount).toBe(1);
    expect(state.db.carts.has(UID)).toBe(false);

    // Duplicate deliveries change nothing.
    await webhook('payment.captured', payment, 'evt_cap_1');
    await webhook('payment.captured', payment);
    expect(state.db.accounts.get(UID).balance).toBe(50);
    expect(state.db.coupons.get('FLAT100').usedCount).toBe(1);
    expect(state.rzp.refunds).toEqual([]);
    expect(await events(orderId)).toEqual(['confirmed']); // no invite for FULL, sent once

    // Ledger: money in, then split between the turf owner and the platform (balances to 0
    // against the customer entry); written once despite the duplicate deliveries.
    const ledger = ledgerEntries(orderId).map((e) => [e.account, e.amountPaise, e.purpose]);
    expect(ledger).toEqual([
      ['customer', 136200, 'turf_booking'],
      [`payee:turf:${TURF_ID}`, expect.any(Number), 'turf_booking'],
      ['commission', expect.any(Number), 'turf_booking'],
    ]);
    expect(ledger[1][1] + ledger[2][1]).toBe(136200);
    expect(ledger[1][1]).toBeGreaterThan(ledger[2][1]);
  });

  it('GET /orders/:id asks Razorpay when the webhook is late (at most every 10 s)', async () => {
    seedCart();
    const { order: created, checkout } = (await createOrder(fullBody)).body.data;
    const url = `/api/orders/${created.orderId}`;
    expect((await request(app).get(url).set(AUTH)).body.data.order.status).toBe('pending_payment');

    // Paid, but no webhook yet: within 10 s of the last check Razorpay is not asked again.
    state.rzp.payments.set('pay_LATE_WH', {
      id: 'pay_LATE_WH',
      order_id: checkout.razorpayOrderId,
      status: 'captured',
      amount: checkout.amount,
    });
    expect((await request(app).get(url).set(AUTH)).body.data.order.status).toBe('pending_payment');
    resetGatewaySync(); // 10 s later
    const res = await request(app).get(url).set(AUTH);
    expect(res.body.data.order.status).toBe('confirmed');
    expect(confirmedBookings()).toHaveLength(2);
    expect(holds()).toHaveLength(0);

    // The webhook arrives afterwards: nothing changes, nothing refunded.
    await webhook('payment.captured', {
      id: 'pay_LATE_WH',
      order_id: checkout.razorpayOrderId,
      amount: checkout.amount,
    });
    expect(order(created.orderId).status).toBe('confirmed');
    expect(state.rzp.refunds).toEqual([]);
    expect(await events(created.orderId)).toEqual(['confirmed']);
  });

  it('cancel (Checkout closed) asks Razorpay first', async () => {
    const start = async () => {
      seedCart();
      return (await createOrder(fullBody)).body.data;
    };
    const cancel = (id) => request(app).post(`/api/orders/${id}/cancel`).set(AUTH).send({});

    // Nothing paid: cancelled, the slots are free at once.
    let created = (await start()).order;
    let res = await cancel(created.orderId);
    expect(res.body.data).toMatchObject({ result: 'closed', order: { status: 'cancelled' } });
    expect(holds()).toHaveLength(0);

    // Razorpay unreachable: 502, the order and its hold stay.
    const second = await start();
    created = second.order;
    const { checkout } = second;
    state.rzp.failFetch = true;
    res = await cancel(created.orderId);
    expect(res.status).toBe(502);
    expect(order(created.orderId).status).toBe('pending_payment');
    expect(holds()).toHaveLength(2);
    state.rzp.failFetch = false;

    // Still authorizing: 409, keep polling.
    state.rzp.payments.set('pay_AUTH', {
      id: 'pay_AUTH',
      order_id: checkout.razorpayOrderId,
      status: 'authorized',
      amount: checkout.amount,
    });
    res = await cancel(created.orderId);
    expect(res.status).toBe(409);
    expect(order(created.orderId).status).toBe('pending_payment');

    // The money went through: the booking is confirmed instead of cancelled.
    state.rzp.payments.set('pay_AUTH', {
      ...state.rzp.payments.get('pay_AUTH'),
      status: 'captured',
    });
    res = await cancel(created.orderId);
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ result: 'confirmed', order: { status: 'confirmed' } });
    expect(confirmedBookings()).toHaveLength(2);
    expect(state.rzp.refunds).toEqual([]);
  });

  it('payment.failed keeps the discount reservation; a retry still confirms', async () => {
    seedCart({ pointsToUse: 100 });
    const { order: created, checkout } = (await createOrder(fullBody)).body.data;
    const orderId = created.orderId;
    await webhook('payment.failed', {
      id: 'pay_BAD',
      order_id: checkout.razorpayOrderId,
      error_description: 'Payment declined by bank',
    });
    expect(order(orderId)).toMatchObject({
      status: 'failed',
      failureReason: 'Payment declined by bank',
    });
    expect(order(orderId).shares[0]).toMatchObject({ status: 'failed' });
    expect(holds()).toHaveLength(2); // kept for a retry until the hold runs out
    expect(state.db.accounts.get(UID).holds[`order_${orderId}`].points).toBe(100);
    expect(state.rzp.refunds).toEqual([]);

    await webhook('payment.captured', { id: 'pay_GOOD', order_id: checkout.razorpayOrderId });
    expect(order(orderId).status).toBe('confirmed');
    expect(state.db.accounts.get(UID).balance).toBe(250); // 300 - 100 + 50
  });

  it('cancelling a confirmed booking refunds it (optimum) and gives the points / coupon back', async () => {
    seedCart({ couponCode: 'FLAT100', pointsToUse: 300 });
    const { order: created, checkout } = (await createOrder(fullBody)).body.data;
    await webhook('payment.captured', { id: 'pay_C1', order_id: checkout.razorpayOrderId });
    expect(state.db.accounts.get(UID).balance).toBe(50);

    const res = await request(app).delete(`/api/orders/${created.orderId}`).set(AUTH);
    expect(res.body.data.order.status).toBe('refund_initiated');
    expect(state.rzp.refunds).toEqual([
      expect.objectContaining({ paymentId: 'pay_C1', speed: 'optimum' }),
    ]);
    expect(state.db.accounts.get(UID).balance).toBe(300); // +300 returned, -50 booking points
    expect(state.db.coupons.get('FLAT100').usedCount).toBe(0);
    expect(confirmedBookings()).toHaveLength(0);

    await webhook('refund.processed', {
      id: 'rfnd_pay_C1',
      payment_id: 'pay_C1',
      notes: { kind: 'order', orderId: created.orderId },
    });
    expect(order(created.orderId)).toMatchObject({ status: 'refunded', open: false });

    // Ledger: the owner payout and commission are reversed, the refund takes the money out.
    const entries = ledgerEntries(created.orderId);
    const sum = (account) =>
      entries.filter((e) => e.account === account).reduce((a, e) => a + e.amountPaise, 0);
    expect(entries.map((e) => e.kind).sort()).toEqual(
      ['payment', 'payment', 'payment', 'refund', 'reversal', 'reversal'].sort(),
    );
    expect(sum('customer')).toBe(0);
    expect(sum(`payee:turf:${TURF_ID}`)).toBe(0);
    expect(sum('commission')).toBe(0);
  });
});

describe('SPLIT: organizer in the app, teammates by their own Razorpay Payment Link', () => {
  it('splits to the paisa; the teammate pays their link, the organizer pays in the app; then it books', async () => {
    state.db.turfs.get(TURF_ID).price = 1100;
    seedCart({ timeSlots: ['9 AM - 10 AM'], couponCode: 'FLAT100' });
    const res = await createOrder(splitBody);
    expect(res.status).toBe(201);
    const { order: created, checkout } = res.body.data;
    const orderId = created.orderId;
    // 1100 - 100 + 16.50 fee = 1016.50 -> teammate 508.00, organizer 508.50
    expect(created).toMatchObject({ status: 'pending_split', amount: 1016.5 });
    expect(checkout.participants.map((p) => p.amountPaise)).toEqual([50850, 50800]);
    // Organizer: one auto-capture Razorpay order for Checkout in the app.
    expect(state.rzp.orders).toEqual([
      expect.objectContaining({ amountPaise: 50850, capture: 'automatic' }),
    ]);
    const [organizer, teammate] = checkout.participants;
    expect(organizer).toMatchObject({ razorpayOrderId: expect.any(String), paymentLinkUrl: null });
    // Teammate: their own Payment Link for exactly their share, expiring with the hold.
    const [link] = [...state.rzp.links.values()];
    expect(teammate).toMatchObject({ razorpayOrderId: null, paymentLinkUrl: link.short_url });
    expect(link).toMatchObject({
      amount: 50800,
      notes: expect.objectContaining({ kind: 'order', orderId, shareIndex: '1' }),
    });
    expect(order(orderId).paymentLinkIds).toEqual([link.id]);
    expect(await events(orderId)).toEqual(['split_created']);

    await webhook('payment.authorized', {
      id: 'pay_S0',
      order_id: organizer.razorpayOrderId,
      amount: 50850,
    });
    expect(order(orderId).shares.map((s) => s.status)).toEqual(['authorized', 'pending']);
    expect(state.rzp.captures).toEqual([]); // not captured until everyone has paid
    expect(state.db.coupons.get('FLAT100').usedCount).toBe(0);
    await flush();
    // The progress push is asked for (sharePaid itself skips the organizer's own payment).
    expect(state.pushes).toEqual([['share_paid', 0]]);

    // Public pay page: masked phones, no payment ids, no link details.
    const page = await request(app).get(`/api/orders/split/${checkout.splitGroupId}`);
    expect(page.body.data.order.shares[1].phone).not.toBe(TEAMMATE.phone);
    expect(page.body.data.order.shares[0].razorpayPaymentId).toBeUndefined();
    expect(page.body.data.order.shares[1].paymentLinkUrl).toBeUndefined();

    // The teammate pays their link but the webhook is late: the organizer's screen asks
    // Razorpay, finds the paid link, and the organizer's share is captured.
    await payLink(orderId, 1, { webhook: false });
    resetGatewaySync();
    const polled = await request(app).get(`/api/orders/${orderId}`).set(AUTH);
    expect(polled.body.data.order.status).toBe('confirmed');
    expect(state.rzp.captures).toEqual([{ paymentId: 'pay_S0', amountPaise: 50850 }]);
    expect(order(orderId)).toMatchObject({ status: 'confirmed', captureState: 'done' });
    expect(order(orderId).shares.map((s) => s.status)).toEqual(['captured', 'captured']);
    expect(confirmedBookings()).toEqual([
      expect.objectContaining({ splitGroupId: checkout.splitGroupId, orderId }),
    ]);
    expect(state.db.coupons.get('FLAT100').usedCount).toBe(1);

    // The late webhooks change nothing.
    await webhook('payment.captured', { id: 'pay_S0', order_id: organizer.razorpayOrderId });
    expect(state.db.coupons.get('FLAT100').usedCount).toBe(1);
    expect(state.rzp.refunds).toEqual([]);
    expect(await events(orderId)).toEqual(['split_created', 'confirmed']);
    // The turf owner gets one push for the confirmed booking.
    expect(state.pushes.filter(([e]) => e === 'owner_booked')).toEqual([['owner_booked', orderId]]);
    const ledger = ledgerEntries(orderId);
    expect(
      ledger
        .filter((e) => e.account === 'customer')
        .map((e) => e.amountPaise)
        .sort(),
    ).toEqual([50800, 50850]);
    expect(
      ledger.filter((e) => e.account !== 'customer').reduce((a, e) => a + e.amountPaise, 0),
    ).toBe(101650);
  });

  it('the organizer pays last: their authorization captures it and books', async () => {
    seedCart();
    const { order: created, checkout } = (await createOrder(splitBody)).body.data;
    const orderId = created.orderId;
    await payLink(orderId, 1);
    expect(order(orderId).shares.map((s) => s.status)).toEqual(['pending', 'captured']);
    expect(order(orderId).status).toBe('pending_split');
    await webhook('payment.authorized', {
      id: 'pay_O0',
      order_id: checkout.participants[0].razorpayOrderId,
    });
    expect(order(orderId)).toMatchObject({ status: 'confirmed' });
    expect(state.rzp.captures.map((c) => c.paymentId)).toEqual(['pay_O0']);
  });

  it('the organizer is auto-captured: payment.captured counts, the last link books it', async () => {
    seedCart();
    const { order: created, checkout } = (await createOrder(splitBody)).body.data;
    const orderId = created.orderId;
    const [organizer] = checkout.participants;
    state.rzp.payments.set('pay_AC0', {
      id: 'pay_AC0',
      status: 'captured',
      amount: organizer.amountPaise,
      order_id: organizer.razorpayOrderId,
      created_at: Math.floor(Date.now() / 1000),
    });
    // Razorpay may deliver payment.captured before (or without) payment.authorized.
    await webhook('payment.captured', {
      id: 'pay_AC0',
      order_id: organizer.razorpayOrderId,
      amount: organizer.amountPaise,
      created_at: Math.floor(Date.now() / 1000),
    });
    expect(order(orderId).shares.map((s) => s.status)).toEqual(['captured', 'pending']);
    expect(order(orderId).status).toBe('pending_split');
    // A late payment.authorized for the same payment changes nothing.
    await webhook('payment.authorized', {
      id: 'pay_AC0',
      order_id: organizer.razorpayOrderId,
      amount: organizer.amountPaise,
    });
    expect(order(orderId).shares[0].status).toBe('captured');

    await payLink(orderId, 1);
    expect(order(orderId)).toMatchObject({ status: 'confirmed' });
    expect(state.rzp.captures).toEqual([]); // nothing left to capture by the server
    expect(state.rzp.refunds).toEqual([]);
  });

  it('auto-captured organizer, teammate never pays: expired and the organizer refunded', async () => {
    seedCart();
    const { order: created, checkout } = (await createOrder(splitBody)).body.data;
    const orderId = created.orderId;
    const [organizer] = checkout.participants;
    state.rzp.payments.set('pay_AX0', {
      id: 'pay_AX0',
      status: 'captured',
      amount: organizer.amountPaise,
      order_id: organizer.razorpayOrderId,
      created_at: Math.floor(Date.now() / 1000),
    });
    await webhook('payment.captured', {
      id: 'pay_AX0',
      order_id: organizer.razorpayOrderId,
      amount: organizer.amountPaise,
      created_at: Math.floor(Date.now() / 1000),
    });
    await orderExpiry.sweep({ now: new Date(Date.now() + 31 * 60_000) });
    await flush();
    expect(['refund_initiated', 'expired']).toContain(order(orderId).status);
    expect(order(orderId).shares[0]).toMatchObject({
      status: 'captured',
      refundStatus: 'initiated',
    });
    expect(state.rzp.refunds).toEqual([
      expect.objectContaining({ paymentId: 'pay_AX0', amountPaise: organizer.amountPaise }),
    ]);
    expect(confirmedBookings()).toEqual([]);
  });

  it('auto-captured organizer paying after the deadline: never booked, refunded', async () => {
    seedCart();
    const { order: created, checkout } = (await createOrder(splitBody)).body.data;
    const orderId = created.orderId;
    const [organizer] = checkout.participants;
    await payLink(orderId, 1); // the teammate paid in time
    const late = Math.floor((Date.now() + 31 * 60_000) / 1000);
    state.rzp.payments.set('pay_AL0', {
      id: 'pay_AL0',
      status: 'captured',
      amount: organizer.amountPaise,
      order_id: organizer.razorpayOrderId,
      created_at: late,
    });
    await webhook('payment.captured', {
      id: 'pay_AL0',
      order_id: organizer.razorpayOrderId,
      amount: organizer.amountPaise,
      created_at: late,
    });
    await flush();
    expect(order(orderId).status).not.toBe('confirmed');
    expect(confirmedBookings()).toEqual([]);
    expect(state.rzp.refunds.map((r) => r.paymentId).sort()).toEqual(
      ['pay_AL0', order(orderId).shares[1].razorpayPaymentId].sort(),
    );
  });

  it('a payment link Razorpay cannot create: 502, nothing held, no order', async () => {
    seedCart();
    state.rzp.failLink = true;
    const res = await createOrder(splitBody);
    expect(res.status).toBe(502);
    expect(holds()).toHaveLength(0);
    expect(state.db.orders.size).toBe(0);
  });

  it('cancel: the authorized organizer share is captured and refunded, the links are cancelled', async () => {
    seedCart({ pointsToUse: 200 });
    const { order: created, checkout } = (await createOrder(splitBody)).body.data;
    const orderId = created.orderId;
    const [organizer] = checkout.participants;
    authorizedAtRazorpay('pay_A0', organizer);
    await webhook('payment.authorized', { id: 'pay_A0', order_id: organizer.razorpayOrderId });

    const res = await request(app)
      .post(`/api/orders/${orderId}/cancel`)
      .set(AUTH)
      .send({ reason: 'plans changed' });
    expect(res.status).toBe(200);
    // Razorpay has no "void": the server captures the authorized share and refunds it now,
    // instead of leaving the money blocked for days.
    expect(res.body.data.order).toMatchObject({ status: 'refund_initiated' });
    expect(order(orderId).shares[0]).toMatchObject({
      status: 'captured',
      uncapturedPaymentIds: ['pay_A0'],
      releasedPaymentIds: ['pay_A0'],
      refundStatus: 'initiated',
    });
    expect(state.rzp.captures).toEqual([
      { paymentId: 'pay_A0', amountPaise: organizer.amountPaise },
    ]);
    expect(state.rzp.refunds).toEqual([
      expect.objectContaining({
        paymentId: 'pay_A0',
        amountPaise: organizer.amountPaise,
        speed: 'optimum',
      }),
    ]);
    // The teammate's link stops taking payments.
    expect(state.rzp.cancelledLinks).toEqual([order(orderId).shares[1].paymentLinkId]);
    expect(order(orderId).shares[1]).toMatchObject({
      status: 'cancelled',
      paymentLinkStatus: 'cancelled',
    });
    expect(holds()).toHaveLength(0);
    expect(state.db.accounts.get(UID)).toEqual({ balance: 300, holds: {} });
    expect(await events(orderId)).toEqual(['split_created', 'cancelled']);

    // Our own capture comes back as payment.captured: nothing more happens (no second refund).
    await webhook('payment.captured', { id: 'pay_A0', order_id: organizer.razorpayOrderId });
    expect(state.rzp.refunds).toHaveLength(1);

    await webhook('refund.processed', { id: 'rfnd_pay_A0', payment_id: 'pay_A0', notes: {} });
    expect(order(orderId)).toMatchObject({ status: 'refunded', open: false });
  });

  it('cancel after the teammate paid and the organizer capture failed: both refunded, release retried', async () => {
    seedCart();
    const { order: created, checkout } = (await createOrder(splitBody)).body.data;
    const orderId = created.orderId;
    const [organizer] = checkout.participants;
    state.rzp.failCapture.add('pay_P0');
    authorizedAtRazorpay('pay_P0', organizer);
    await webhook('payment.authorized', { id: 'pay_P0', order_id: organizer.razorpayOrderId });
    const teammatePayment = await payLink(orderId, 1);
    expect(order(orderId)).toMatchObject({ status: 'pending_split', captureState: 'partial' });
    expect(order(orderId).shares.map((s) => s.status)).toEqual(['authorized', 'captured']);

    await request(app).delete(`/api/orders/${orderId}`).set(AUTH);
    expect(order(orderId).status).toBe('refund_initiated');
    // The teammate's captured link payment is refunded and they are told (WhatsApp + email).
    expect(state.rzp.refunds).toEqual([
      expect.objectContaining({ paymentId: teammatePayment, speed: 'optimum' }),
    ]);
    expect(await events(orderId)).toContain('link_refund_1');
    // Razorpay still refuses the organizer's capture: kept, with the error, for the sweeper.
    expect(order(orderId)).toMatchObject({ open: true });
    expect(order(orderId).shares[0]).toMatchObject({
      status: 'cancelled',
      uncapturedPaymentIds: ['pay_P0'],
      releaseAttempts: { pay_P0: 1 },
    });
    expect(order(orderId).shares[0].releaseError).toContain('Gateway timeout');

    // Not before the retry backoff; then it goes through.
    state.rzp.failCapture.delete('pay_P0');
    await orderExpiry.sweep({ now: new Date(Date.now() + 30_000) });
    expect(state.rzp.refunds).toHaveLength(1);
    await orderExpiry.sweep({ now: new Date(Date.now() + 3 * 60_000) });
    expect(state.rzp.refunds.map((r) => r.paymentId)).toEqual([teammatePayment, 'pay_P0']);
    expect(order(orderId).shares[0]).toMatchObject({
      status: 'captured',
      releasedPaymentIds: ['pay_P0'],
      refundStatus: 'initiated',
    });

    for (const id of [teammatePayment, 'pay_P0']) {
      await webhook('refund.processed', { id: `rfnd_${id}`, payment_id: id, notes: {} });
    }
    expect(order(orderId)).toMatchObject({ status: 'refunded', open: false });
    // Never confirmed: money in and back out, nothing owed to the owner.
    expect(ledgerEntries(orderId).reduce((sum, e) => sum + e.amountPaise, 0)).toBe(0);
  });
});

describe('SPLIT: every scenario', () => {
  const secs = (date) => Math.floor(date.getTime() / 1000);
  const startSplit = async () => {
    seedCart();
    const { order: created, checkout } = (await createOrder(splitBody)).body.data;
    const [organizer, teammate] = checkout.participants;
    return { orderId: created.orderId, checkout, organizer, teammate };
  };
  const rzpPayment = (id, share, status, createdAt = new Date()) =>
    state.rzp.payments.set(id, {
      id,
      order_id: share.razorpayOrderId,
      status,
      amount: share.amountPaise,
      created_at: secs(createdAt),
    });

  it('both paid but no webhook ever came: the sweeper asks Razorpay at the deadline and books', async () => {
    const { orderId, organizer } = await startSplit();
    rzpPayment('pay_N0', organizer, 'authorized');
    await payLink(orderId, 1, { webhook: false });

    await orderExpiry.sweep({ now: new Date(Date.now() + 31 * 60_000) });
    expect(order(orderId)).toMatchObject({ status: 'confirmed', captureState: 'done' });
    expect(state.rzp.captures.map((c) => c.paymentId)).toEqual(['pay_N0']);
    expect(confirmedBookings()).toHaveLength(2);
  });

  it('paid before the deadline, webhook after it: the payment still counts', async () => {
    const { orderId, organizer } = await startSplit();
    await webhook('payment.authorized', { id: 'pay_T0', order_id: organizer.razorpayOrderId });
    state.db.orders.get(orderId).holdExpiresAt = new Date(Date.now() - 1000).toISOString();

    await payLink(orderId, 1, { at: new Date(Date.now() - 60_000) });
    expect(order(orderId).status).toBe('confirmed');
    expect(state.rzp.captures.map((c) => c.paymentId)).toEqual(['pay_T0']);
  });

  it('the teammate paid after the deadline: the split expires and both payers are refunded', async () => {
    const { orderId, organizer } = await startSplit();
    rzpPayment('pay_L0', organizer, 'authorized');
    await webhook('payment.authorized', { id: 'pay_L0', order_id: organizer.razorpayOrderId });
    state.db.orders.get(orderId).holdExpiresAt = new Date(Date.now() - 60_000).toISOString();
    const late = await payLink(orderId, 1);

    expect(order(orderId)).toMatchObject({
      status: 'refund_initiated',
      expiredAt: expect.any(String),
    });
    expect(order(orderId).shares.map((s) => [s.status, s.refundStatus])).toEqual([
      ['captured', 'initiated'], // authorized, then captured and refunded
      ['captured', 'initiated'],
    ]);
    expect(state.rzp.captures.map((c) => c.paymentId)).toEqual(['pay_L0']);
    expect(state.rzp.refunds.map((r) => r.paymentId).sort()).toEqual([late, 'pay_L0'].sort());
    expect(holds()).toHaveLength(0);
    expect(confirmedBookings()).toHaveLength(0);
  });

  it('the organizer paid after the deadline: refunded at once, never part of the booking', async () => {
    const { orderId, organizer } = await startSplit();
    state.db.orders.get(orderId).holdExpiresAt = new Date(Date.now() - 60_000).toISOString();
    rzpPayment('pay_LO', organizer, 'authorized');
    await webhook('payment.authorized', {
      id: 'pay_LO',
      order_id: organizer.razorpayOrderId,
      created_at: secs(new Date()),
    });
    await vi.waitFor(() => expect(order(orderId).shares[0].releasedPaymentIds).toEqual(['pay_LO']));
    expect(order(orderId).shares[0]).toMatchObject({ status: 'pending', razorpayPaymentId: null });
    expect(state.rzp.refunds.map((r) => r.paymentId)).toEqual(['pay_LO']);
  });

  it('paid into a cancelled split: refunded at once, and the payer is told so', async () => {
    const { orderId, organizer } = await startSplit();
    await request(app).post(`/api/orders/${orderId}/cancel`).set(AUTH).send({});
    expect(order(orderId)).toMatchObject({ status: 'cancelled', open: false }); // nobody had paid
    expect(state.rzp.cancelledLinks).toHaveLength(1);

    // The teammate paid their link just before it was cancelled.
    const linkPayment = await payLink(orderId, 1);
    expect(state.rzp.refunds.map((r) => r.paymentId)).toEqual([linkPayment]);
    expect(order(orderId)).toMatchObject({ status: 'refund_initiated' });

    // The organizer's late authorization is captured and refunded too.
    rzpPayment('pay_C0', organizer, 'authorized');
    await webhook('payment.authorized', { id: 'pay_C0', order_id: organizer.razorpayOrderId });
    await vi.waitFor(() => expect(order(orderId).shares[0].releasedPaymentIds).toEqual(['pay_C0']));
    expect(state.rzp.refunds.map((r) => r.paymentId)).toEqual([linkPayment, 'pay_C0']);
    expect(await events(orderId)).toEqual([
      'split_created',
      'cancelled',
      'link_refund_1',
      'late_refund_0',
    ]);
  });

  it('the pay page offers Checkout only to the organizer (teammates pay their link)', async () => {
    const { orderId, checkout, organizer } = await startSplit();
    const page = async () =>
      (await request(app).get(`/api/orders/split/${checkout.splitGroupId}`)).body.data.order;
    expect((await page()).shares.map((s) => [s.payable, Boolean(s.razorpayOrderId)])).toEqual([
      [true, true],
      [false, false],
    ]);

    await webhook('payment.authorized', { id: 'pay_P0', order_id: organizer.razorpayOrderId });
    expect((await page()).shares.map((s) => s.payable)).toEqual([false, false]);

    await request(app).delete(`/api/orders/${orderId}`).set(AUTH);
    expect((await page()).shares.map((s) => [s.payable, s.razorpayOrderId])).toEqual([
      [false, null],
      [false, null],
    ]);
  });

  it('the organizer paid twice: the second payment is refunded at once, the first one books', async () => {
    const { orderId, organizer } = await startSplit();
    rzpPayment('pay_D0', organizer, 'authorized');
    rzpPayment('pay_D0b', organizer, 'authorized');
    await webhook('payment.authorized', { id: 'pay_D0', order_id: organizer.razorpayOrderId });
    await webhook('payment.authorized', { id: 'pay_D0b', order_id: organizer.razorpayOrderId });
    await vi.waitFor(() =>
      expect(order(orderId).shares[0].releasedPaymentIds).toEqual(['pay_D0b']),
    );
    expect(order(orderId).shares[0]).toMatchObject({
      status: 'authorized',
      razorpayPaymentId: 'pay_D0',
      uncapturedPaymentIds: ['pay_D0b'],
    });
    expect(state.rzp.captures.map((c) => c.paymentId)).toEqual(['pay_D0b']);
    expect(state.rzp.refunds.map((r) => r.paymentId)).toEqual(['pay_D0b']);

    // Its payment.captured (our own capture) changes nothing.
    await webhook('payment.captured', { id: 'pay_D0b', order_id: organizer.razorpayOrderId });
    expect(order(orderId).shares[0]).toMatchObject({
      status: 'authorized',
      razorpayPaymentId: 'pay_D0',
    });

    await payLink(orderId, 1);
    expect(order(orderId).status).toBe('confirmed');
    expect(state.rzp.captures.map((c) => c.paymentId)).toEqual(['pay_D0b', 'pay_D0']);
    expect(state.rzp.refunds.map((r) => r.paymentId)).toEqual(['pay_D0b']); // only the extra one
  });

  it('a payment of the wrong amount is refunded at once and the organizer can pay again', async () => {
    const { orderId, organizer } = await startSplit();
    state.rzp.payments.set('pay_W0', {
      id: 'pay_W0',
      order_id: organizer.razorpayOrderId,
      status: 'authorized',
      amount: 100,
    });
    await webhook('payment.authorized', {
      id: 'pay_W0',
      order_id: organizer.razorpayOrderId,
      amount: 100,
    });
    await vi.waitFor(() => expect(order(orderId).shares[0].releasedPaymentIds).toEqual(['pay_W0']));
    expect(order(orderId).shares[0]).toMatchObject({ status: 'pending', razorpayPaymentId: null });
    expect(state.rzp.captures).toEqual([{ paymentId: 'pay_W0', amountPaise: 100 }]);
    expect(state.rzp.refunds.map((r) => r.paymentId)).toEqual(['pay_W0']);

    rzpPayment('pay_W0b', organizer, 'authorized');
    await webhook('payment.authorized', { id: 'pay_W0b', order_id: organizer.razorpayOrderId });
    await payLink(orderId, 1);
    expect(order(orderId).status).toBe('confirmed');
  });

  it('already refunded by Razorpay itself: recorded as released, never captured or refunded again', async () => {
    const { orderId, organizer } = await startSplit();
    rzpPayment('pay_X0', organizer, 'authorized');
    await webhook('payment.authorized', { id: 'pay_X0', order_id: organizer.razorpayOrderId });
    state.rzp.payments.get('pay_X0').status = 'refunded'; // Razorpay's own auto-refund
    await request(app).post(`/api/orders/${orderId}/cancel`).set(AUTH).send({});
    expect(order(orderId)).toMatchObject({ status: 'cancelled', open: false });
    expect(order(orderId).shares[0]).toMatchObject({
      status: 'cancelled',
      releasedPaymentIds: ['pay_X0'],
    });
    expect(state.rzp.captures).toEqual([]);
    expect(state.rzp.refunds).toEqual([]);
  });

  it('a release that keeps failing stops after the last retry (an admin is alerted)', async () => {
    const { orderId, organizer } = await startSplit();
    rzpPayment('pay_Z0', organizer, 'authorized');
    state.rzp.failCapture.add('pay_Z0');
    await webhook('payment.authorized', { id: 'pay_Z0', order_id: organizer.razorpayOrderId });
    await request(app).post(`/api/orders/${orderId}/cancel`).set(AUTH).send({});
    expect(order(orderId).shares[0].releaseAttempts).toEqual({ pay_Z0: 1 });
    for (let hours = 2; hours <= 12; hours += 2) {
      await orderExpiry.sweep({ now: new Date(Date.now() + hours * 3_600_000) });
    }
    expect(order(orderId).shares[0].releaseAttempts).toEqual({ pay_Z0: 5 });
    expect(order(orderId)).toMatchObject({ status: 'cancelled', open: false });
    expect(state.rzp.refunds).toEqual([]);
  });

  it('the cart keeps the split while it collects: own hold free, who paid, kept for the hold', async () => {
    seedCart();
    state.db.carts.get(UID).expiresAt = new Date(Date.now() + 5 * 60_000).toISOString();
    const { order: created } = (await createOrder(splitBody)).body.data;
    // The cart lives as long as the slots can stay held.
    expect(state.db.carts.get(UID).expiresAt).toBe(order(created.orderId).captureExpiresAt);
    await payLink(created.orderId, 1);

    const { cart } = (await request(app).get('/api/cart').set(AUTH)).body.data;
    expect(cart.availability).toEqual({ available: true, unavailableSlots: [] });
    expect(cart.canCheckout).toBe(false);
    expect(cart.pendingOrder).toMatchObject({
      orderId: created.orderId,
      paymentMode: 'SPLIT',
      holdExpiresAt: order(created.orderId).holdExpiresAt,
      split: { splitCount: 2, paidCount: 1 },
    });
    // Another player still sees the slots as taken.
    const other = 'testUserUid0000000000003';
    state.db.carts.set(other, { ...state.db.carts.get(UID), userUid: other });
    const theirs = await request(app)
      .get('/api/cart')
      .set({ Authorization: `Bearer test:user:${other}` });
    expect(theirs.body.data.cart.availability.available).toBe(false);
    expect(theirs.body.data.cart.pendingOrder).toBeNull();
  });

  it('a failed payment can be retried by the organizer', async () => {
    const { orderId, organizer } = await startSplit();
    await webhook('payment.failed', {
      id: 'pay_F0',
      order_id: organizer.razorpayOrderId,
      error_description: 'UPI request declined',
    });
    expect(order(orderId)).toMatchObject({ status: 'pending_split' });
    expect(order(orderId).shares[0]).toMatchObject({ status: 'failed' });
    await payLink(orderId, 1);
    await webhook('payment.authorized', { id: 'pay_F0b', order_id: organizer.razorpayOrderId });
    expect(order(orderId).status).toBe('confirmed');
  });

  it('a capture that fails is retried by the sweeper until it confirms', async () => {
    const { orderId, organizer } = await startSplit();
    state.rzp.failCapture.add('pay_R0');
    await webhook('payment.authorized', { id: 'pay_R0', order_id: organizer.razorpayOrderId });
    await payLink(orderId, 1);
    expect(order(orderId)).toMatchObject({ status: 'pending_split', captureState: 'partial' });
    // Everyone paid: the slots stay held for the whole capture window, past the deadline.
    expect(holds().map((h) => h.holdExpiresAt)).toEqual([
      order(orderId).captureExpiresAt,
      order(orderId).captureExpiresAt,
    ]);
    const other = 'testUserUid0000000000003';
    state.db.carts.set(other, { ...state.db.carts.get(UID), userUid: other });
    const blocked = await request(app)
      .post('/api/orders')
      .set({ Authorization: `Bearer test:user:${other}` })
      .send({ ...fullBody, cartId: other });
    expect(blocked.status).toBe(409);

    state.rzp.failCapture.clear();
    // After the hold: not expired, the capture is still possible (manual capture window).
    await orderExpiry.sweep({ now: new Date(Date.now() + 31 * 60_000) });
    expect(order(orderId)).toMatchObject({ status: 'confirmed', captureState: 'done' });
    expect(state.rzp.refunds).toEqual([]);
  });

  it('two taps at once on a split: one order, the other answer points to it', async () => {
    seedCart();
    const [a, b] = await Promise.all([createOrder(splitBody), createOrder(splitBody)]);
    const statuses = [a.status, b.status].sort();
    expect(statuses).toEqual([201, 409]);
    const created = a.status === 201 ? a : b;
    const refused = a.status === 201 ? b : a;
    expect(refused.body.error).toMatchObject({
      message: 'You already have an order waiting for payment for these slots',
      details: { orderId: created.body.data.order.orderId },
    });
  });
});

describe('30-minute hold expiry', () => {
  it('the sweeper expires unpaid orders, frees the slots, refunds payers, leaves points / coupon alone', async () => {
    seedCart({ couponCode: 'FLAT100', pointsToUse: 300 });
    const { order: created, checkout } = (await createOrder(splitBody)).body.data;
    authorizedAtRazorpay('pay_E0', checkout.participants[0]);
    await webhook('payment.authorized', {
      id: 'pay_E0',
      order_id: checkout.participants[0].razorpayOrderId,
    });

    await orderExpiry.sweep({ now: new Date(Date.now() + 10 * 60_000) });
    expect(order(created.orderId).status).toBe('pending_split'); // not due yet

    await orderExpiry.sweep({ now: new Date(Date.now() + 31 * 60_000) });
    expect(order(created.orderId)).toMatchObject({
      status: 'refund_initiated',
      expiredAt: expect.any(String),
    });
    expect(order(created.orderId).shares.map((s) => s.status)).toEqual(['captured', 'expired']);
    expect(holds()).toHaveLength(0);
    // The organizer's authorized share: captured and refunded, not left blocked.
    expect(state.rzp.captures.map((c) => c.paymentId)).toEqual(['pay_E0']);
    expect(state.rzp.refunds.map((r) => r.paymentId)).toEqual(['pay_E0']);
    expect(state.db.accounts.get(UID)).toEqual({ balance: 300, holds: {} });
    expect(state.db.coupons.get('FLAT100')).toMatchObject({ usedCount: 0, holds: {} });
    expect(await events(created.orderId)).toEqual(['split_created', 'expired']);
    await orderExpiry.sweep({ now: new Date(Date.now() + 32 * 60_000) });
    expect(await events(created.orderId)).toEqual(['split_created', 'expired']); // once
    expect(state.rzp.refunds).toHaveLength(1); // never twice
  });

  it('reading an order expires it lazily; a payment captured afterwards is refunded', async () => {
    seedCart();
    const { order: created, checkout } = (await createOrder(fullBody)).body.data;
    state.db.orders.get(created.orderId).holdExpiresAt = new Date(Date.now() - 1000).toISOString();

    const res = await request(app).get(`/api/orders/${created.orderId}`).set(AUTH);
    expect(res.body.data.order.status).toBe('expired');
    expect(holds()).toHaveLength(0);

    await webhook('payment.captured', { id: 'pay_LATE', order_id: checkout.razorpayOrderId });
    expect(order(created.orderId).status).toBe('refund_initiated');
    expect(state.rzp.refunds).toEqual([
      expect.objectContaining({ paymentId: 'pay_LATE', speed: 'optimum' }),
    ]);
    // The player was told the booking expired, then that the late payment is refunded.
    expect(await events(created.orderId)).toEqual(['expired', 'late_refund_0']);
  });
});

describe('retired checkouts', () => {
  it('refunds a late payment for a trial or plan order made before the payments platform', async () => {
    for (const kind of ['trial', 'coaching_plan']) {
      state.rzp.refunds.length = 0;
      const res = await webhook('payment.captured', {
        id: `pay_OLD_${kind}`,
        order_id: `order_OLD_${kind}`,
        amount: 29_900,
        status: 'captured',
        notes: { kind },
      });
      expect(res.status).toBe(200);
      expect(state.rzp.refunds).toEqual([
        expect.objectContaining({ paymentId: `pay_OLD_${kind}`, speed: 'normal' }),
      ]);
    }
  });
});

describe('online bookings reach the owner and admin (Turfs.timeSlots)', () => {
  const OWNER_AUTH = { Authorization: 'Bearer test:owner:testOwnerUid000000000001' };
  const ADMIN_AUTH = { Authorization: 'Bearer test:admin:testAdminUid000000000001' };

  it('a paid order shows in the owner and admin bookings, earnings and schedule, and locks the hours', async () => {
    const { toIst, addMinutes } = await import('#src/modules/coaching/trial-time.js');
    const { toSlotDate } = await import('#src/modules/bookings/booking-date.js');
    const date = toIst(addMinutes(new Date(), 24 * 60)).date;
    const { daySlot, monthSlot } = toSlotDate(date);
    seedCart({ bookingDate: date, daySlot, monthSlot });
    const base = `/api/partners/me/turfs/${TURF_ID}`;
    const scheduleOf = async () =>
      (await request(app).get(`${base}/schedule`).query({ date }).set(OWNER_AUTH)).body.data.slots;
    const stateOf = (slots, label) => slots.find((s) => s.timeSlot === label).status;

    const res = await createOrder(fullBody);
    expect(res.status).toBe(201);
    const { order: created, checkout } = res.body.data;

    // While the customer pays: held, not a booking yet, and nobody can take the hour.
    expect(stateOf(await scheduleOf(), '9 AM - 10 AM')).toBe('held');
    let owner = await request(app).get('/api/partners/me/bookings').set(OWNER_AUTH);
    expect(owner.body.data.summary.bookings).toBe(0);
    const offlineBody = {
      date,
      timeSlots: ['9 AM - 10 AM'],
      customer: { type: 'guest', name: 'Walk In', phone: '9876543210' },
      payment: { status: 'paid', method: 'cash' },
    };
    expect(
      (await request(app).post(`${base}/offline-bookings`).set(OWNER_AUTH).send(offlineBody))
        .status,
    ).toBe(409);

    // Razorpay captures; the webhook confirms the order.
    const payment = {
      id: 'pay_OWNERVIEW1',
      order_id: checkout.razorpayOrderId,
      amount: checkout.amount,
    };
    expect((await webhook('payment.captured', payment)).status).toBe(200);
    expect(order(created.orderId).status).toBe('confirmed');

    const slots = await scheduleOf();
    expect(stateOf(slots, '9 AM - 10 AM')).toBe('booked');
    expect(stateOf(slots, '10 AM - 11 AM')).toBe('booked');
    expect(slots.find((s) => s.timeSlot === '9 AM - 10 AM').booking).toMatchObject({
      source: 'online',
      paymentStatus: 'paid',
      reference: created.orderId,
    });

    owner = await request(app).get('/api/partners/me/bookings').set(OWNER_AUTH);
    const stored = confirmedBookings();
    const commission = stored.reduce((sum, b) => sum + b.commission, 0);
    expect(owner.body.data.summary).toMatchObject({
      bookings: 1,
      slotsBooked: 2,
      // What the customer paid: 2 x 800 + the platform fee (stored per hour by the order).
      revenue: {
        total: created.amount,
        online: created.amount,
        offline: 0,
        collected: created.amount,
      },
    });
    expect(created.amount).toBe(1612);
    expect(owner.body.data.summary.revenue.ownerEarnings).toBeCloseTo(
      created.amount - commission,
      2,
    );
    expect(owner.body.data.bookings[0]).toMatchObject({
      id: created.orderId,
      date,
      timeSlots: ['9 AM - 10 AM', '10 AM - 11 AM'],
      source: 'online',
      status: 'confirmed',
      customer: { userUid: UID, type: 'registered' },
      payment: { status: 'paid', amount: created.amount, transactionId: 'pay_OWNERVIEW1' },
    });

    const admin = await request(app).get('/api/admin/bookings').set(ADMIN_AUTH);
    expect(admin.body.data.summary).toMatchObject({
      bookings: 1,
      turfsBooked: 1,
      revenue: { total: created.amount },
    });

    // Booked hours stay locked for offline bookings and cannot be disabled or re-opened.
    expect(
      (await request(app).post(`${base}/offline-bookings`).set(OWNER_AUTH).send(offlineBody))
        .status,
    ).toBe(409);
    const hours = { date, timeSlots: ['10 AM - 11 AM'] };
    expect(
      (await request(app).post(`${base}/schedule/disable`).set(OWNER_AUTH).send(hours)).status,
    ).toBe(409);
    expect(
      (await request(app).post(`${base}/schedule/enable`).set(OWNER_AUTH).send(hours)).status,
    ).toBe(409);
    expect(confirmedBookings()).toHaveLength(2);
  });
});
