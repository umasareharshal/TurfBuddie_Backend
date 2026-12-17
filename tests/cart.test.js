/**
 * Cart, coupons and loyalty discounts, offline: the pricing order, coupon rules, point /
 * coupon reservations and their settlement, and the /api/cart endpoints with in-memory
 * repositories (no Firebase).
 */
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => {
  const db = {
    turfs: new Map(),
    bookings: new Map(), // turfId -> raw booking maps
    carts: new Map(),
    accounts: new Map(), // uid -> { balance, holds }
    coupons: new Map(), // CODE -> raw coupon
    redemptions: [], // { code, userUid }
    writes: [],
    orders: new Map(), // orderId -> raw order (the player's checkouts in progress)
  };
  const fakeAuth = {
    async verifyIdToken(token) {
      const match = /^test:user:(.+)$/.exec(token);
      if (!match) throw Object.assign(new Error('bad'), { code: 'auth/argument-error' });
      return { uid: match[1] };
    },
  };
  return { db, fakeAuth };
});

vi.mock('#src/infrastructure/firebase.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getAdminAuth: () => state.fakeAuth,
}));

// GET /api/cart starts a lazy order-expiry sweep; keep it away from Firestore here.
vi.mock('#src/modules/orders/order-expiry.js', () => ({
  orderExpiry: { sweepSoon: () => {} },
}));

vi.mock('#src/modules/turfs/turfs.repository.js', () => ({
  turfsRepository: { findById: async (id) => state.db.turfs.get(id) ?? null },
}));

vi.mock('#src/modules/bookings/bookings.repository.js', async () => {
  const { normalizeBooking } = await import('#src/modules/bookings/booking.model.js');
  return {
    bookingsRepository: {
      listByTurf: async (turfId) =>
        (state.db.bookings.get(turfId) ?? []).map((raw) => normalizeBooking(raw, turfId)),
    },
  };
});

vi.mock('#src/modules/cart/carts.repository.js', async () => {
  const { normalizeCart, cartWriteSchema } = await import('#src/modules/cart/cart.model.js');
  const { toEntity } = await import('#src/core/db/entity.js');
  const repo = {
    findByUser: async (uid) =>
      state.db.carts.has(uid) ? toEntity(uid, state.db.carts.get(uid), normalizeCart) : null,
    save: async (uid, data) => {
      state.db.carts.set(uid, cartWriteSchema.parse({ ...data, userUid: uid }));
    },
    delete: async (uid) => {
      state.db.carts.delete(uid);
    },
    deleteIfFor: async () => {},
  };
  return { cartsRepository: repo };
});

vi.mock('#src/modules/orders/orders.repository.js', async () => {
  const { normalizeOrder } = await import('#src/modules/orders/order.model.js');
  const { toEntity } = await import('#src/core/db/entity.js');
  return {
    ordersRepository: {
      listByUser: async (uid) =>
        [...state.db.orders]
          .filter(([, raw]) => raw.userUid === uid)
          .map(([id, raw]) => toEntity(id, raw, normalizeOrder)),
    },
  };
});

vi.mock('#src/modules/loyalty/loyalty.repository.js', () => ({
  loyaltyRepository: {
    getAccount: async (uid) => {
      const acc = state.db.accounts.get(uid);
      return { exists: Boolean(acc), balance: acc?.balance ?? 0, holds: acc?.holds ?? {} };
    },
    saveAccount: async (uid, data, { tx } = {}) => {
      state.db.writes.push({ op: 'loyalty.save', uid, data, tx });
      state.db.accounts.set(uid, { ...data });
    },
    setHolds: async (uid, holds, { tx } = {}) => {
      state.db.writes.push({ op: 'loyalty.holds', uid, holds, tx });
      state.db.accounts.set(uid, { balance: 0, ...state.db.accounts.get(uid), holds });
    },
  },
}));

vi.mock('#src/modules/coupons/coupons.repository.js', async () => {
  const { normalizeCoupon, normalizeCouponCode } =
    await import('#src/modules/coupons/coupon.model.js');
  const { toEntity } = await import('#src/core/db/entity.js');
  return {
    couponsRepository: {
      findByCode: async (code) => {
        const id = normalizeCouponCode(code);
        const raw = state.db.coupons.get(id);
        return raw ? toEntity(id, raw, normalizeCoupon) : null;
      },
      countRedemptions: async (code, uid) =>
        state.db.redemptions.filter((r) => r.code === code && r.userUid === uid).length,
      setHolds: async (code, holds, { tx } = {}) => {
        state.db.writes.push({ op: 'coupon.holds', code, holds, tx });
        state.db.coupons.get(code).holds = holds;
      },
      redeem: async (code, { holds, redemption }, { tx } = {}) => {
        state.db.writes.push({ op: 'coupon.redeem', code, redemption, tx });
        const coupon = state.db.coupons.get(code);
        coupon.holds = holds;
        coupon.usedCount = (coupon.usedCount ?? 0) + 1;
        state.db.redemptions.push({ code, ...redemption });
      },
    },
  };
});

const { priceBooking } = await import('#src/modules/payments/pricing.js');
const { evaluateCoupon, normalizeCoupon, couponDiscountFor } =
  await import('#src/modules/coupons/coupon.model.js');
const { heldPoints, pruneHolds, holdRef } = await import('#src/modules/payments/holds.js');
const { discounts } = await import('#src/modules/payments/discounts.js');
const { createApp } = await import('#src/app.js');

const app = createApp();
const UID = 'testUserUid0000000000001';
const AUTH = { Authorization: `Bearer test:user:${UID}` };
const TURF_ID = 'testTurfId00000000000001';
const NOW = new Date('2026-11-29T06:00:00Z');
const later = (min) => new Date(Date.now() + min * 60_000).toISOString();
const earlier = (min) => new Date(Date.now() - min * 60_000).toISOString();

/** The sample selection from the checkout screen, on a date far in the future. */
const sample = (overrides = {}) => ({
  turfId: TURF_ID,
  turfName: 'Anything the app sends',
  userUid: 'someone-else',
  sport: 'football',
  format: '7v7',
  bookingDate: '2027-03-14',
  monthSlot: '14 Mar',
  daySlot: 'Sunday',
  timeSlots: ['9 AM - 10 AM', '10 AM - 11 AM'],
  slotCount: 2,
  pricePerSlot: 800.0,
  subtotal: 1600.0,
  ...overrides,
});

const coupon = (overrides = {}) => normalizeCoupon({ type: 'flat', value: 100, ...overrides });

beforeEach(() => {
  const { db } = state;
  for (const m of [db.turfs, db.bookings, db.carts, db.accounts, db.coupons, db.orders]) m.clear();
  db.redemptions.length = 0;
  db.writes.length = 0;
  db.turfs.set(TURF_ID, {
    id: TURF_ID,
    name: 'Test Turf Alpha',
    price: 800,
    active: true,
    sport: ['Cricket', 'Football'],
    formats: ['5v5', '7v7'],
  });
  db.accounts.set(UID, { balance: 300, holds: {} });
  db.coupons.set('FLAT100', { code: 'FLAT100', type: 'flat', value: 100, active: true });
  db.coupons.set('TEN', {
    code: 'TEN',
    type: 'percent',
    value: 10,
    maxDiscount: 120,
    active: true,
    perUserLimit: 0,
  });
});

describe('priceBooking: subtotal -> coupon -> points -> platform fee', () => {
  it('prices the sample selection (2 x ₹800) with a 1.5% fee on one slot', () => {
    expect(priceBooking({ slotPrice: 800, slotCount: 2 })).toMatchObject({
      basePrice: 1600,
      couponDiscount: 0,
      loyaltyDiscount: 0,
      platformFee: 12,
      total: 1612,
      perSlot: { price: 806, commission: 40.3, payout: 765.7 },
    });
  });

  it('applies the coupon first, then points on what is left (2 points = ₹1)', () => {
    const p = priceBooking({
      slotPrice: 800,
      slotCount: 2,
      redeemPoints: true,
      pointsBalance: 301,
      coupon: { code: 'FLAT100', type: 'flat', value: 100 },
    });
    expect(p).toMatchObject({
      couponCode: 'FLAT100',
      couponDiscount: 100,
      loyaltyDiscount: 150,
      pointsToRedeem: 300, // the odd point stays on the account
      discountTotal: 250,
      total: 1362, // 1600 - 100 - 150 + 12
    });
  });

  it('never discounts below the platform fee and only redeems the points needed', () => {
    const p = priceBooking({
      slotPrice: 800,
      slotCount: 1,
      redeemPoints: true,
      pointsBalance: 5000,
      coupon: { code: 'X', type: 'flat', value: 500 },
    });
    expect(p).toMatchObject({ couponDiscount: 500, loyaltyDiscount: 300, pointsToRedeem: 600 });
    expect(p.total).toBe(12);
  });

  it('caps percent coupons at maxDiscount and flat coupons at the subtotal', () => {
    expect(couponDiscountFor(coupon({ type: 'percent', value: 10, maxDiscount: 120 }), 1600)).toBe(
      120,
    );
    expect(couponDiscountFor(coupon({ type: 'percent', value: 15 }), 1600)).toBe(240);
    expect(couponDiscountFor(coupon({ value: 5000 }), 1600)).toBe(1600);
  });
});

describe('evaluateCoupon', () => {
  const ctx = { subtotal: 1600, turfId: 't1', userUid: 'u1', userRedemptions: 0, now: NOW };

  it('accepts a valid coupon', () => {
    expect(evaluateCoupon(coupon(), ctx)).toEqual({ ok: true, discount: 100 });
  });

  it.each([
    [null, 'Invalid coupon code'],
    [coupon({ active: false }), 'This coupon is no longer active'],
    [coupon({ validUntil: '2026-11-01T00:00:00Z' }), 'This coupon has expired'],
    [coupon({ validFrom: '2026-12-01T00:00:00Z' }), 'This coupon is not active yet'],
    [coupon({ turfIds: ['other'] }), 'This coupon is not valid for this turf'],
    [coupon({ minOrderAmount: 2000 }), 'This coupon needs a booking of at least ₹2000'],
    [coupon({ usageLimit: 5, usedCount: 5 }), 'This coupon has been fully used'],
  ])('refuses %#', (c, message) => {
    expect(evaluateCoupon(c, ctx)).toEqual({ ok: false, message });
  });

  it('is single use per player by default; perUserLimit 0 = unlimited', () => {
    expect(evaluateCoupon(coupon(), { ...ctx, userRedemptions: 1 }).ok).toBe(false);
    expect(evaluateCoupon(coupon({ perUserLimit: 0 }), { ...ctx, userRedemptions: 9 }).ok).toBe(
      true,
    );
  });

  it("counts other checkouts' active reservations, but not expired ones or its own", () => {
    const holds = {
      booking_a: { userUid: 'u2', expiresAt: '2026-11-29T06:20:00Z' },
      booking_old: { userUid: 'u3', expiresAt: '2026-11-29T05:00:00Z' },
    };
    const limited = coupon({ usageLimit: 1, holds });
    expect(evaluateCoupon(limited, ctx)).toMatchObject({ ok: false });
    expect(evaluateCoupon(limited, { ...ctx, ref: 'booking_a' })).toMatchObject({ ok: true });
    const mine = coupon({ holds: { booking_b: { userUid: 'u1', expiresAt: later(10) } } });
    expect(evaluateCoupon(mine, { ...ctx, now: new Date() }).message).toMatch(/already applied/);
  });
});

describe('reservations (holds)', () => {
  it('counts only active point reservations and prunes expired ones', () => {
    const holds = {
      booking_a: { points: 100, expiresAt: later(10) },
      booking_b: { points: 50, expiresAt: earlier(1) },
    };
    expect(heldPoints(holds)).toBe(100);
    expect(heldPoints(holds, new Date(), 'booking_a')).toBe(0);
    expect(pruneHolds(holds, new Date(), { drop: 'booking_a', add: { x: { points: 2 } } })).toEqual(
      { x: { points: 2 } },
    );
  });
});

describe('discounts: reserve at checkout, deduct only when paid', () => {
  const input = { slotPrice: 800, slotCount: 2, turfId: TURF_ID };

  it('treats points reserved by another checkout as unavailable', async () => {
    state.db.accounts.set(UID, {
      balance: 300,
      holds: { booking_other: { points: 200, expiresAt: later(20) } },
    });
    const ctx = await discounts.load({ userUid: UID });
    const quote = discounts.quote(ctx, { ...input, pointsToUse: 300 });
    expect(quote.loyalty).toMatchObject({ balance: 300, available: 100, used: 100 });
    expect(quote.problems.points).toBe('You have only 100 loyalty points available');
    expect(() => discounts.assertUsable(quote)).toThrow(/only 100/);
  });

  it('reserves, then settles once: points deducted, coupon counted, holds dropped', async () => {
    const ref = holdRef.order('order_1');
    const ctx = await discounts.load({ userUid: UID, couponCode: 'flat100' });
    const quote = discounts.quote(ctx, { ...input, pointsToUse: 200 });
    expect(quote.pricing).toMatchObject({ couponDiscount: 100, pointsToRedeem: 200, total: 1412 });

    await discounts.reserve('TX', ctx, { ref, pricing: quote.pricing, expiresAt: later(30) });
    expect(state.db.accounts.get(UID).balance).toBe(300); // not deducted yet
    expect(state.db.accounts.get(UID).holds[ref].points).toBe(200);
    expect(state.db.coupons.get('FLAT100').holds[ref].userUid).toBe(UID);
    expect(state.db.coupons.get('FLAT100').usedCount).toBeUndefined();

    const paid = await discounts.load({ userUid: UID, couponCode: 'FLAT100' });
    await discounts.settleLoyalty('TX', paid, { ref, redeem: 200, credit: 50 });
    await discounts.settleCoupon('TX', paid, {
      ref,
      discount: 100,
      turfId: TURF_ID,
      paymentId: 'pay_1',
    });
    expect(state.db.accounts.get(UID)).toEqual({ balance: 150, holds: {} });
    expect(state.db.coupons.get('FLAT100')).toMatchObject({ usedCount: 1, holds: {} });
    expect(state.db.redemptions).toEqual([
      expect.objectContaining({ code: 'FLAT100', userUid: UID, ref, paymentId: 'pay_1' }),
    ]);
    expect(state.db.writes.every((w) => w.tx === 'TX')).toBe(true);
  });

  it('releases the reservations on refund / cancellation without deducting', async () => {
    const ref = holdRef.order('group1');
    const ctx = await discounts.load({ userUid: UID, couponCode: 'FLAT100' });
    const { pricing } = discounts.quote(ctx, { ...input, redeemPoints: true });
    await discounts.reserve('TX', ctx, { ref, pricing, expiresAt: later(30) });

    await discounts.release('TX', await discounts.load({ userUid: UID, couponCode: 'FLAT100' }), {
      ref,
    });
    expect(state.db.accounts.get(UID)).toEqual({ balance: 300, holds: {} });
    expect(state.db.coupons.get('FLAT100')).toMatchObject({ holds: {} });
    expect(state.db.redemptions).toHaveLength(0);
  });

  it('refuses a checkout whose discount changed after the player saw it', async () => {
    const shown = discounts.quote(await discounts.load({ userUid: UID }), {
      ...input,
      redeemPoints: true,
    });
    state.db.accounts.set(UID, {
      balance: 300,
      holds: { booking_other: { points: 100, expiresAt: later(20) } },
    });
    const fresh = discounts.quote(await discounts.load({ userUid: UID }), {
      ...input,
      redeemPoints: true,
    });
    expect(() => discounts.assertUnchanged(shown, fresh)).toThrow(/discount changed/);
  });
});

describe('/api/cart', () => {
  const addToCart = (body) => request(app).post('/api/cart').set(AUTH).send(body);
  const patchCart = (body) => request(app).patch('/api/cart').set(AUTH).send(body);

  it('needs a login', async () => {
    expect((await request(app).get('/api/cart')).status).toBe(401);
  });

  it('adds the sample selection, priced by the server', async () => {
    const res = await addToCart(sample({ pricePerSlot: 1 }));
    expect(res.status).toBe(200);
    const { cart } = res.body.data;
    expect(cart).toMatchObject({
      turfId: TURF_ID,
      turfName: 'Test Turf Alpha',
      sport: 'Football',
      format: '7v7',
      bookingDate: '2027-03-14',
      monthSlot: '14 Mar',
      daySlot: 'Sunday',
      slotCount: 2,
      pricePerSlot: 800,
      availability: { available: true, unavailableSlots: [] },
      coupon: null,
      loyalty: { balance: 300, available: 300, used: 0, maxUsablePoints: 300 },
      pricing: { subtotal: 1600, totalDiscount: 0, platformFee: 12, total: 1612 },
      canCheckout: true,
      checkout: {
        holdMinutes: 30,
        body: {
          turfId: TURF_ID,
          date: '2027-03-14',
          timeSlots: ['9 AM - 10 AM', '10 AM - 11 AM'],
          couponCode: null,
          pointsToUse: 0,
        },
      },
    });
    expect(cart.notices).toContain('The price per slot is now ₹800');
    expect(state.db.carts.get(UID).userUid).toBe(UID); // from the token, not the body
    expect(Date.parse(cart.expiresAt) - Date.parse(cart.updatedAt)).toBe(30 * 60_000);

    const read = await request(app).get('/api/cart').set(AUTH);
    expect(read.body.data.cart.pricing.total).toBe(1612);
  });

  it('applies, changes and removes the coupon and points, recalculating each time', async () => {
    await addToCart(sample());

    let cart = (await patchCart({ couponCode: 'flat100' })).body.data.cart;
    expect(cart.coupon).toMatchObject({ code: 'FLAT100', applied: true, discount: 100 });
    expect(cart.pricing.total).toBe(1512);

    cart = (await patchCart({ redeemPoints: true })).body.data.cart;
    expect(cart.loyalty).toMatchObject({ used: 300, discount: 150 });
    expect(cart.pricing).toMatchObject({ totalDiscount: 250, total: 1362 });
    expect(cart.checkout.body).toMatchObject({ couponCode: 'FLAT100', pointsToUse: 300 });

    cart = (await patchCart({ couponCode: 'ten', pointsToUse: 41 })).body.data.cart;
    expect(cart.coupon.discount).toBe(120);
    expect(cart.loyalty).toMatchObject({ requested: 41, used: 40, discount: 20 });
    expect(cart.pricing.total).toBe(1472); // 1600 - 120 - 20 + 12

    cart = (await patchCart({ couponCode: null, redeemPoints: false })).body.data.cart;
    expect(cart.coupon).toBeNull();
    expect(cart.pricing.total).toBe(1612);

    // Nothing is reserved or deducted by the cart.
    expect(state.db.writes).toEqual([]);
  });

  it('rejects bad coupons, too many points and taken slots with a clear message', async () => {
    await addToCart(sample());
    let res = await patchCart({ couponCode: 'NOPE' });
    expect([res.status, res.body.error.message]).toEqual([400, 'Invalid coupon code']);
    res = await patchCart({ pointsToUse: 500 });
    expect([res.status, res.body.error.message]).toEqual([
      400,
      'You have only 300 loyalty points available',
    ]);

    state.db.bookings.set(TURF_ID, [
      {
        turfId: TURF_ID,
        timeSlot: '10 AM - 11 AM',
        daySlot: 'Sunday',
        monthSlot: '14 Mar',
        status: 'pending',
        holdExpiresAt: later(10),
      },
    ]);
    res = await addToCart(sample());
    expect(res.status).toBe(409);
    expect(res.body.error.details).toEqual({ unavailableSlots: ['10 AM - 11 AM'] });

    // An expired hold does not block the slot.
    state.db.bookings.get(TURF_ID)[0].holdExpiresAt = earlier(1);
    expect((await addToCart(sample())).status).toBe(200);
  });

  it('reports (does not fail) problems that appear after the cart was saved', async () => {
    await addToCart(sample({ couponCode: 'FLAT100', redeemPoints: true }));
    state.db.coupons.get('FLAT100').active = false;
    state.db.accounts.set(UID, { balance: 100, holds: {} });

    const { cart } = (await request(app).get('/api/cart').set(AUTH)).body.data;
    expect(cart.coupon).toMatchObject({
      applied: false,
      message: 'This coupon is no longer active',
    });
    expect(cart.loyalty).toMatchObject({ used: 100 });
    expect(cart.pricing.total).toBe(1562);
    expect(cart.canCheckout).toBe(false);
  });

  it('validates the selection against the turf and the date', async () => {
    const cases = [
      [{ sport: 'Tennis' }, 'This turf does not offer sport "Tennis"'],
      [{ slotCount: 3 }, 'slotCount is 3 but 2 time slots were sent'],
      [{ daySlot: 'Monday' }, '2027-03-14 is a Sunday, not a Monday'],
      [{ monthSlot: '15 Mar' }, 'bookingDate and monthSlot are different days'],
      [
        { bookingDate: '2020-01-05', monthSlot: '5 Jan', daySlot: 'Sunday' },
        'This date has already passed',
      ],
      [{ turfId: 'missing' }, 'Turf not found'],
    ];
    for (const [overrides, message] of cases) {
      const res = await addToCart(sample(overrides));
      expect(res.body.error?.message, JSON.stringify(overrides)).toBe(message);
    }
  });

  it('split started: the own hold is not "taken", the cart shows who has paid', async () => {
    await addToCart(sample());
    const hold = (timeSlot, userUid) => ({
      turfId: TURF_ID,
      timeSlot,
      daySlot: 'Sunday',
      monthSlot: '14 Mar',
      status: 'pending',
      userUid,
      holdExpiresAt: later(30),
    });
    state.db.bookings.set(TURF_ID, [hold('9 AM - 10 AM', UID), hold('10 AM - 11 AM', UID)]);
    const share = (index, role, name, status) => ({
      index,
      role,
      name,
      amountPaise: 80600,
      status,
    });
    state.db.orders.set('order1', {
      userUid: UID,
      paymentMode: 'split',
      status: 'pending_split',
      turfId: TURF_ID,
      monthSlot: '14 Mar',
      timeSlots: ['9 AM - 10 AM', '10 AM - 11 AM'],
      amountPaise: 161200,
      splitGroupId: 'grp1',
      splitLink: 'https://app.test/split-pay/grp1',
      shares: [
        share(0, 'organizer', 'Organizer', 'pending'),
        share(1, 'teammate', 'Mate', 'authorized'),
      ],
      holdExpiresAt: later(30),
      captureExpiresAt: later(40),
    });

    const { cart } = (await request(app).get('/api/cart').set(AUTH)).body.data;
    expect(cart.availability).toEqual({ available: true, unavailableSlots: [] });
    expect(cart.canCheckout).toBe(false); // a second split for the same slots is refused
    expect(cart.pendingOrder).toMatchObject({
      orderId: 'order1',
      paymentMode: 'SPLIT',
      status: 'pending_split',
      amount: 1612,
      split: {
        splitGroupId: 'grp1',
        splitCount: 2,
        paidCount: 1,
        members: [
          { index: 0, role: 'organizer', amount: 806, status: 'pending', paid: false },
          { index: 1, role: 'teammate', amount: 806, status: 'authorized', paid: true },
        ],
      },
    });
    expect(cart.notices.some((n) => n.startsWith('Split payment in progress: 1 of 2 paid'))).toBe(
      true,
    );

    // Someone else's hold still takes the slot.
    state.db.bookings.get(TURF_ID)[1].userUid = 'someone-else';
    const after = (await request(app).get('/api/cart').set(AUTH)).body.data.cart;
    expect(after.availability.unavailableSlots).toEqual(['10 AM - 11 AM']);

    // Hold over: no pending order any more, checkout possible again.
    state.db.bookings.set(TURF_ID, []);
    const raw = state.db.orders.get('order1');
    raw.holdExpiresAt = earlier(15);
    raw.captureExpiresAt = earlier(5);
    const free = (await request(app).get('/api/cart').set(AUTH)).body.data.cart;
    expect([free.pendingOrder, free.canCheckout]).toEqual([null, true]);
  });

  it('expires after BOOKING_HOLD_MINUTES and can be cleared', async () => {
    await addToCart(sample());
    state.db.carts.get(UID).expiresAt = earlier(1);
    expect((await request(app).get('/api/cart').set(AUTH)).body.data).toEqual({
      cart: null,
      expired: true,
      message: 'Your cart has expired',
    });
    expect((await patchCart({ redeemPoints: true })).status).toBe(404);

    await addToCart(sample());
    expect((await request(app).delete('/api/cart').set(AUTH)).status).toBe(204);
    expect((await request(app).get('/api/cart').set(AUTH)).body.data).toEqual({ cart: null });
  });
});
