/**
 * Cart: the checkout screen before payment. Adding to the cart and changing the coupon or
 * points re-prices the selection on the server (payments/discounts.js, the same code the
 * checkout charges with), and checks that the slots are still free.
 *
 * Nothing is reserved or deducted here: no slot hold, no points, no coupon use. Those are
 * reserved at checkout and deducted only when the payment is confirmed.
 *
 * Once checkout started (POST /api/orders) the cart stays until the slot hold ends and shows
 * that order (`pendingOrder`: the hold timer and, for a split, who has paid). The player's
 * own hold never counts as "taken" here.
 */
import { config } from '#src/config/index.js';
import {
  BadRequestError,
  ConflictError,
  GoneError,
  NotFoundError,
} from '#src/core/errors/index.js';
import { isOnSlotDate, toSlotDate } from '#src/modules/bookings/booking-date.js';
import { bookingsRepository } from '#src/modules/bookings/bookings.repository.js';
import { normalizeCouponCode } from '#src/modules/coupons/coupon.model.js';
import { matchTurfOption, resolveSlotDay, slotTaken } from '#src/modules/payments/booking-slots.js';
import { discounts } from '#src/modules/payments/discounts.js';
import { PAYABLE_STATUSES } from '#src/modules/orders/order.model.js';
import { ordersRepository } from '#src/modules/orders/orders.repository.js';
import { turfsRepository } from '#src/modules/turfs/turfs.repository.js';
import { todayInIndia } from '#src/modules/v1/v1-slots.js';

import { cartsRepository } from './carts.repository.js';

const expiresAfter = (now) => new Date(now.getTime() + config.payments.holdMinutes * 60_000);
const isExpired = (cart, now) => Boolean(cart.expiresAt) && cart.expiresAt <= now;
const same = (a, b) => String(a).trim().toLowerCase() === String(b).trim().toLowerCase();

function bookableTurf(turf) {
  if (!turf) throw new NotFoundError('Turf not found');
  if (turf.active === false) throw new BadRequestError('This turf is not taking bookings');
  if (!turf.price) throw new BadRequestError('This turf has no price set');
  return turf;
}

function resolveDay(input, now) {
  const bookingDate = input.bookingDate ?? input.date ?? null;
  const { daySlot, monthSlot } = resolveSlotDay({
    date: bookingDate,
    daySlot: input.daySlot,
    monthSlot: input.monthSlot,
  });
  if (bookingDate) {
    const slotDate = toSlotDate(bookingDate);
    if (input.monthSlot && !isOnSlotDate(input.monthSlot, slotDate)) {
      throw new BadRequestError('bookingDate and monthSlot are different days');
    }
    if (input.daySlot && !same(input.daySlot, daySlot)) {
      throw new BadRequestError(`${bookingDate} is a ${daySlot}, not a ${input.daySlot}`);
    }
    if (bookingDate < todayInIndia(now)) throw new BadRequestError('This date has already passed');
  }
  return { bookingDate, daySlot, monthSlot };
}

const PAID_SHARES = ['authorized', 'captured'];
const rupees = (paise) => Math.round(paise) / 100;

/**
 * The player's unpaid order for this cart's slots (checkout started, hold still running), as
 * the cart shows it, or null.
 */
async function pendingOrderOf(userUid, cart, now) {
  const orders = await ordersRepository.listByUser(userUid);
  const order = orders.find(
    (o) =>
      PAYABLE_STATUSES.includes(o.status) &&
      o.turfId === cart.turfId &&
      o.monthSlot === cart.monthSlot &&
      o.timeSlots.some((label) => cart.timeSlots.includes(label)) &&
      Math.max(o.holdExpiresAt?.getTime() ?? 0, o.captureExpiresAt?.getTime() ?? 0) > now.getTime(),
  );
  if (!order) return null;
  const split = order.paymentMode === 'split';
  return {
    orderId: order.id,
    paymentMode: order.paymentMode.toUpperCase(),
    status: order.status,
    timeSlots: order.timeSlots,
    amount: rupees(order.amountPaise),
    holdExpiresAt: order.holdExpiresAt.toISOString(),
    split: split
      ? {
          splitGroupId: order.splitGroupId,
          splitLink: order.splitLink,
          splitCount: order.shares.length,
          paidCount: order.shares.filter((s) => PAID_SHARES.includes(s.status)).length,
          members: order.shares.map((s) => ({
            index: s.index,
            role: s.role,
            name: s.name,
            amount: rupees(s.amountPaise),
            status: s.status,
            paid: PAID_SHARES.includes(s.status),
          })),
        }
      : null,
  };
}

/**
 * Prices a stored cart. `strict` (add / change): a taken slot, a bad coupon or too few points
 * is an error. Otherwise (reading the cart) problems are reported in the response.
 */
async function priceCart(userUid, cart, { strict, now, turf: knownTurf = null }) {
  const turf = knownTurf ?? (await turfsRepository.findById(cart.turfId));
  bookableTurf(turf);

  const [bookings, ctx, pendingOrder] = await Promise.all([
    bookingsRepository.listByTurf(turf.id),
    discounts.load({ userUid, couponCode: cart.couponCode }),
    pendingOrderOf(userUid, cart, now),
  ]);
  // The player's own checkout hold is not "taken" for them.
  const ownHold = (b) => b.userUid === userUid && b.status === 'pending';
  const unavailableSlots = cart.timeSlots.filter((label) =>
    slotTaken(bookings, cart.monthSlot, label, ownHold, now),
  );
  const quote = discounts.quote(ctx, {
    slotPrice: turf.price,
    slotCount: cart.timeSlots.length,
    turfId: turf.id,
    pointsToUse: cart.pointsToUse,
    redeemPoints: cart.redeemPoints,
    now,
  });

  if (strict) {
    if (unavailableSlots.length) {
      throw new ConflictError(`Already booked: ${unavailableSlots.join(', ')}`, {
        unavailableSlots,
      });
    }
    discounts.assertUsable(quote);
  }

  const { pricing } = quote;
  const notices = [];
  if (quote.problems.points) {
    notices.push(`${quote.problems.points}; the discount uses ${pricing.pointsToRedeem} points`);
  }
  if (quote.problems.coupon) notices.push(`Coupon ${cart.couponCode}: ${quote.problems.coupon}`);
  if (unavailableSlots.length) {
    notices.push(`No longer available: ${unavailableSlots.join(', ')}`);
  }
  // A split already collecting holds these slots: checking out again would be refused.
  const splitWaiting = pendingOrder?.paymentMode === 'SPLIT';
  if (splitWaiting) {
    const { paidCount, splitCount } = pendingOrder.split;
    notices.push(
      `Split payment in progress: ${paidCount} of ${splitCount} paid. The slot is held until ${pendingOrder.holdExpiresAt}.`,
    );
  }

  const available = unavailableSlots.length === 0;
  const day = cart.bookingDate
    ? { date: cart.bookingDate }
    : { daySlot: cart.daySlot, monthSlot: cart.monthSlot };
  return {
    turfId: turf.id,
    turfName: turf.name ?? cart.turfName ?? '',
    sport: cart.sport ?? null,
    format: cart.format ?? null,
    bookingDate: cart.bookingDate ?? null,
    monthSlot: cart.monthSlot,
    daySlot: cart.daySlot,
    timeSlots: cart.timeSlots,
    slotCount: cart.timeSlots.length,
    pricePerSlot: turf.price,
    availability: { available, unavailableSlots },
    coupon: quote.coupon,
    loyalty: quote.loyalty,
    pricing: {
      subtotal: pricing.basePrice,
      couponDiscount: pricing.couponDiscount,
      loyaltyDiscount: pricing.loyaltyDiscount,
      totalDiscount: pricing.discountTotal,
      platformFee: pricing.platformFee,
      total: pricing.total,
    },
    canCheckout: available && !splitWaiting && !quote.problems.coupon && pricing.total >= 1,
    // Checkout already started for these slots (slot held): FULL resumes the same payment on
    // POST /api/orders; SPLIT shows who has paid until the hold ends.
    pendingOrder,
    // The selection POST /api/orders charges for. pointsToUse is exact, so the charge matches
    // this preview.
    checkout: {
      holdMinutes: config.payments.holdMinutes,
      body: {
        turfId: turf.id,
        ...day,
        timeSlots: cart.timeSlots,
        sport: cart.sport ?? null,
        format: cart.format ?? null,
        couponCode: quote.coupon?.applied ? quote.coupon.code : null,
        pointsToUse: pricing.pointsToRedeem,
      },
    },
    notices,
    createdAt: cart.createdAt,
    updatedAt: cart.updatedAt,
    expiresAt: cart.expiresAt,
  };
}

/** Saves the cart, then returns its priced view (dates as the stored ISO strings). */
async function saveAndView(userUid, stored, view) {
  await cartsRepository.save(userUid, stored);
  return {
    ...view,
    createdAt: stored.createdAt,
    updatedAt: stored.updatedAt,
    expiresAt: stored.expiresAt,
  };
}

export const cartService = {
  /** Add to cart: replaces the player's cart with this selection. */
  async add(userUid, input, now = new Date()) {
    const { bookingDate, daySlot, monthSlot } = resolveDay(input, now);
    const timeSlots = [...new Set(input.timeSlots)];
    if (input.slotCount !== undefined && input.slotCount !== timeSlots.length) {
      throw new BadRequestError(
        `slotCount is ${input.slotCount} but ${timeSlots.length} time slots were sent`,
      );
    }
    const turf = bookableTurf(await turfsRepository.findById(input.turfId));

    const stored = {
      userUid,
      turfId: turf.id,
      turfName: turf.name ?? '',
      sport: matchTurfOption(input.sport, turf.sport, 'sport'),
      format: matchTurfOption(input.format, turf.formats, 'format'),
      bookingDate,
      daySlot,
      monthSlot,
      timeSlots,
      couponCode: input.couponCode ? normalizeCouponCode(input.couponCode) : null,
      pointsToUse: input.pointsToUse ?? null,
      redeemPoints: input.pointsToUse === undefined && Boolean(input.redeemPoints),
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
      expiresAt: expiresAfter(now).toISOString(),
    };
    const view = await priceCart(userUid, stored, { strict: true, now, turf });

    // The app's own numbers are only compared, so it can tell the player the price changed.
    if (input.pricePerSlot !== undefined && input.pricePerSlot !== turf.price) {
      view.notices.push(`The price per slot is now ₹${turf.price}`);
    }
    if (input.subtotal !== undefined && input.subtotal !== view.pricing.subtotal) {
      view.notices.push(`The subtotal is ₹${view.pricing.subtotal}`);
    }
    return saveAndView(userUid, stored, view);
  },

  /**
   * The cart, priced now. @returns {Promise<{ cart: object | null, expired?: boolean,
   *   message?: string }>} cart null when empty, expired or the turf stopped taking bookings
   */
  async get(userUid, now = new Date()) {
    const cart = await cartsRepository.findByUser(userUid);
    if (!cart) return { cart: null };
    if (isExpired(cart, now)) {
      await cartsRepository.delete(userUid);
      return { cart: null, expired: true, message: 'Your cart has expired' };
    }
    try {
      return { cart: await priceCart(userUid, cart, { strict: false, now }) };
    } catch (err) {
      if (!(err instanceof NotFoundError || err instanceof BadRequestError)) throw err;
      await cartsRepository.delete(userUid);
      return { cart: null, message: `Your cart was removed: ${err.message}` };
    }
  },

  /** Apply / change / remove the coupon and choose the points; re-prices the cart. */
  async update(userUid, patch, now = new Date()) {
    const cart = await cartsRepository.findByUser(userUid);
    if (!cart) throw new NotFoundError('Your cart is empty');
    if (isExpired(cart, now)) {
      await cartsRepository.delete(userUid);
      throw new GoneError('Your cart has expired. Please choose your slots again.');
    }

    const stored = {
      userUid,
      turfId: cart.turfId,
      turfName: cart.turfName ?? '',
      sport: cart.sport ?? null,
      format: cart.format ?? null,
      bookingDate: cart.bookingDate ?? null,
      daySlot: cart.daySlot,
      monthSlot: cart.monthSlot,
      timeSlots: cart.timeSlots,
      couponCode: cart.couponCode ?? null,
      pointsToUse: cart.pointsToUse ?? null,
      redeemPoints: cart.redeemPoints === true,
      createdAt: cart.raw.createdAt,
      updatedAt: now.toISOString(),
      expiresAt: expiresAfter(now).toISOString(),
    };
    if (patch.couponCode !== undefined) {
      stored.couponCode = patch.couponCode ? normalizeCouponCode(patch.couponCode) : null;
    }
    if (patch.pointsToUse !== undefined) {
      stored.pointsToUse = patch.pointsToUse;
      stored.redeemPoints = false;
    } else if (patch.redeemPoints !== undefined) {
      stored.redeemPoints = patch.redeemPoints;
      stored.pointsToUse = patch.redeemPoints ? null : 0;
    }

    const view = await priceCart(userUid, stored, { strict: true, now });
    return saveAndView(userUid, stored, view);
  },

  async clear(userUid) {
    await cartsRepository.delete(userUid);
  },
};
