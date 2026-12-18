/**
 * Orders API: checkout from the cart with Razorpay, paid in FULL by the player or SPLIT
 * between the organizer and teammates.
 *
 *   create   prices the cart on the server, HOLDS the slots for BOOKING_HOLD_MINUTES and
 *            RESERVES the coupon / points (nothing is deducted), then returns what Razorpay
 *            Checkout needs. FULL: one auto-capture Razorpay order. SPLIT: one manual-capture
 *            Razorpay order per person (captured by the server once everyone has paid); every
 *            teammate gets their pay link (WhatsApp + email) straight away and the members pay
 *            in any order, the organizer included. The cart stays while the slots are held
 *            (GET /api/cart shows the order). A repeat of the same FULL checkout (double tap,
 *            retry) returns the same order.
 *   (no verify) only Razorpay completes a payment: the webhook, or a status read asking
 *            Razorpay (syncWithGateway, at most every GATEWAY_SYNC_MS per order and server)
 *            when the webhook is late. Apps poll GET /api/orders/:orderId (split pay page:
 *            GET /api/orders/split/:splitGroupId).
 *   cancel   frees the slots and refunds what was paid (order-lifecycle.js close(); SPLIT
 *            shares that were only authorized are captured and refunded at once). An unpaid
 *            FULL order is checked with Razorpay first: a payment that went through confirms
 *            the booking instead of being cancelled.
 *
 * An order counts as the player's order (GET /api/orders) only once it was paid (isPaidOrder).
 */
import { randomBytes } from 'node:crypto';

import { Timestamp } from 'firebase-admin/firestore';

import { config } from '#src/config/index.js';
import { runInBackground } from '#src/core/background.js';
import { runTransaction } from '#src/core/db/transaction.js';
import {
  BadGatewayError,
  BadRequestError,
  ConflictError,
  ForbiddenError,
  GoneError,
  NotFoundError,
} from '#src/core/errors/index.js';
import { logger } from '#src/core/logger.js';
import { getGateway } from '#src/modules/payments/gateways/index.js';
import { toPaise } from '#src/modules/payments/money.js';
import {
  inferSlotDate,
  isOnSlotDate,
  parseMonthSlot,
  sameSlotLabel,
} from '#src/modules/bookings/booking-date.js';
import { BOOKING_STATUS, PAYOUT_STATUS } from '#src/modules/bookings/booking.model.js';
import { bookingsRepository } from '#src/modules/bookings/bookings.repository.js';
import { cartsRepository } from '#src/modules/cart/carts.repository.js';
import { notificationDeliveriesRepository } from '#src/modules/notifications/notification-deliveries.repository.js';
import { orderNotifications } from '#src/modules/notifications/order-notifications.js';
import { matchTurfOption, resolveSlotDay, slotTaken } from '#src/modules/payments/booking-slots.js';
import { discounts, wantsDiscount } from '#src/modules/payments/discounts.js';
import { holdRef } from '#src/modules/payments/holds.js';
import { splitSharesPaise } from '#src/modules/payments/pricing.js';
import { turfsRepository } from '#src/modules/turfs/turfs.repository.js';
import { maskPhone } from '#src/modules/users/phone.js';
import { todayInIndia } from '#src/modules/v1/v1-slots.js';

import { groupBookingLog, memberPaymentStatus } from './group-booking-log.js';
import { orderExpiry } from './order-expiry.js';
import { memberRefundStatus, orderLifecycle, refundNeedsAttention } from './order-lifecycle.js';
import {
  CLOSED_STATUSES,
  ORDER_STATUS,
  PAYABLE_STATUSES,
  PAYMENT_MODE,
  SHARE_STATUS,
  SPLIT_CHANNEL,
  hasPaymentLinks,
  isLinkGroup,
  newShare,
} from './order.model.js';
import { ordersRepository } from './orders.repository.js';

const rupees = (paise) => Math.round(paise) / 100;
const sameSlots = (a, b) => a.length === b.length && a.every((label) => b.includes(label));

function bookableTurf(turf) {
  if (!turf) throw new NotFoundError('Turf not found');
  if (turf.active === false) throw new BadRequestError('This turf is not taking bookings');
  if (!turf.price) throw new BadRequestError('This turf has no price set');
  return turf;
}

/** The play date as YYYY-MM-DD (carts without bookingDate: inferred from monthSlot). */
function playDate(order) {
  if (order.bookingDate) return order.bookingDate;
  const date = inferSlotDate(order.monthSlot, order.createdAt ?? new Date());
  return date ? date.toISOString().slice(0, 10) : null;
}

/**
 * The order as returned by the API. `publicView` (split pay page for non-participants):
 * masked phones, no emails, no payment ids.
 */
/**
 * Can this share still be paid through Checkout? The order is waiting for payment, the hold
 * is running and the share is unpaid. Otherwise a payment would only be blocked and released.
 */
function sharePayable(order, s, now) {
  return (
    PAYABLE_STATUSES.includes(order.status) &&
    (order.holdExpiresAt?.getTime() ?? 0) > now.getTime() &&
    [SHARE_STATUS.PENDING, SHARE_STATUS.FAILED].includes(s.status) &&
    Boolean(s.razorpayOrderId) &&
    !s.paymentLinkId
  );
}

export function viewOrder(order, { publicView = false, now = new Date() } = {}) {
  const split = order.paymentMode === PAYMENT_MODE.SPLIT;
  const shares = order.shares.map((s) => {
    const payable = sharePayable(order, s, now);
    return {
      index: s.index,
      role: s.role,
      name: s.name,
      phone: publicView ? maskPhone(s.phone ?? '') : s.phone,
      ...(!publicView && { email: s.email }),
      amount: rupees(s.amountPaise),
      amountPaise: s.amountPaise,
      status: s.status,
      // Pay page: only open Checkout for a payable share (no Razorpay order otherwise).
      payable,
      razorpayOrderId: publicView && !payable ? null : s.razorpayOrderId,
      authorizedAt: s.authorizedAt,
      capturedAt: s.capturedAt,
      ...(!publicView && {
        razorpayPaymentId: s.razorpayPaymentId,
        failureReason: s.failureReason,
        refundId: s.refundId,
        refundStatus: s.refundStatus,
        ...(s.paymentLinkId && {
          paymentLinkId: s.paymentLinkId,
          paymentLinkUrl: s.paymentLinkUrl,
          paymentLinkStatus: s.paymentLinkStatus,
        }),
      }),
    };
  });
  const p = order.pricing ?? {};
  return {
    orderId: order.id,
    status: order.status,
    paymentMode: order.paymentMode?.toUpperCase(),
    turfId: order.turfId,
    turfName: order.turfName,
    sport: order.sport,
    format: order.format,
    bookingDate: order.bookingDate,
    daySlot: order.daySlot,
    monthSlot: order.monthSlot,
    timeSlots: order.timeSlots,
    pricing: {
      subtotal: p.basePrice,
      couponCode: p.couponCode ?? null,
      couponDiscount: p.couponDiscount ?? 0,
      loyaltyDiscount: p.loyaltyDiscount ?? 0,
      pointsToRedeem: p.pointsToRedeem ?? 0,
      platformFee: p.platformFee,
      total: p.total,
    },
    amount: rupees(order.amountPaise),
    amountPaise: order.amountPaise,
    currency: order.currency,
    holdExpiresAt: order.holdExpiresAt,
    ...(!publicView && { userDetails: order.userDetails }),
    split: split
      ? {
          splitGroupId: order.splitGroupId,
          channel: order.splitChannel ?? SPLIT_CHANNEL.CHECKOUT,
          splitLink: order.splitLink,
          splitCount: order.shares.length,
          authorizedCount: order.shares.filter((s) =>
            [SHARE_STATUS.AUTHORIZED, SHARE_STATUS.CAPTURED].includes(s.status),
          ).length,
          captureState: order.captureState,
          captureExpiresAt: order.captureExpiresAt,
        }
      : null,
    shares,
    // Deducted / redeemed only once the order is confirmed.
    discountsSettled: Boolean(order.settlement) && order.settlement.reverted !== true,
    failureReason: order.failureReason,
    cancelReason: order.cancelReason,
    createdAt: order.createdAt,
    confirmedAt: order.confirmedAt,
    cancelledAt: order.cancelledAt,
    expiredAt: order.expiredAt,
  };
}

/** Delivery status of the order's notifications (WhatsApp / email per person and event). */
async function notificationStatus(orderId, log) {
  try {
    const deliveries = await notificationDeliveriesRepository.listByOrder(orderId);
    return deliveries
      .map((d) => ({
        event: d.event,
        recipientIndex: d.recipientIndex,
        channel: d.channel,
        status: d.status,
        dryRun: d.dryRun ?? false,
        reason: d.reason ?? null,
        error: d.error ?? null,
        sentAt: d.sentAt ?? null,
      }))
      .sort((a, b) =>
        `${a.event}${a.recipientIndex}${a.channel}`.localeCompare(
          `${b.event}${b.recipientIndex}${b.channel}`,
        ),
      );
  } catch (err) {
    log.warn({ err, orderId }, 'Could not read the notification deliveries');
    return [];
  }
}

function assertOwner(order, auth) {
  if (!order || (order.userUid !== auth.uid && !auth.isAdmin)) {
    throw new NotFoundError('Order not found');
  }
}

/**
 * Money was taken for this order at some point: it is (or was) a real booking. Unpaid
 * checkouts (pending, failed, cancelled from the payment screen, expired) are not.
 */
export const isPaidOrder = (order) =>
  Boolean(order.confirmedAt) ||
  // A group booking only becomes an order when everyone paid (all or nothing): a cancelled
  // group whose payments were refunded never was one.
  (!isLinkGroup(order) &&
    order.shares.some((s) => s.status === SHARE_STATUS.CAPTURED || Boolean(s.refundId)));

const paidPaiseOf = (shares) =>
  shares
    .filter((s) => s.status === SHARE_STATUS.CAPTURED)
    .reduce((sum, s) => sum + s.amountPaise, 0);

/** PENDING_PAYMENT | CONFIRMED | EXPIRED | CANCELLED */
function groupBookingStatus(order) {
  if (order.status === ORDER_STATUS.PENDING_SPLIT) return 'PENDING_PAYMENT';
  if (order.status === ORDER_STATUS.CONFIRMED) return 'CONFIRMED';
  return order.expiredAt ? 'EXPIRED' : 'CANCELLED';
}

/** One member's refund, as stored (amounts in rupees). */
function viewRefund(order, s) {
  const refundStatus = memberRefundStatus(order, s);
  return {
    refundStatus,
    refundId: s.refundId ?? null,
    paymentId: refundStatus === 'NOT_REQUIRED' ? null : s.razorpayPaymentId,
    refundAmount:
      refundStatus === 'NOT_REQUIRED' ? null : rupees(s.refundAmountPaise ?? s.amountPaise),
    initiatedAt: s.refundInitiatedAt ?? null,
    processedAt: refundStatus === 'PROCESSED' ? (s.refundedAt ?? null) : null,
    attempts: s.refundAttempts ?? 0,
    error: refundStatus === 'FAILED' ? (s.refundError ?? null) : null,
    needsAttention: refundNeedsAttention(s),
  };
}

/**
 * GET /api/orders/group/:id/status: where a group booking stands (no contact details, so it
 * can be shown to every member).
 */
export function viewGroupStatus(order) {
  const paid = paidPaiseOf(order.shares);
  const refunding = order.shares.filter((s) =>
    ['INITIATED', 'PROCESSED'].includes(memberRefundStatus(order, s)),
  );
  return {
    groupBookingId: order.splitGroupId,
    orderId: order.id,
    totalAmount: rupees(order.amountPaise),
    paidAmount: rupees(paid),
    pendingAmount: rupees(order.amountPaise - paid),
    members: order.shares.map((s) => ({
      memberId: s.index + 1,
      name: s.name,
      amount: rupees(s.amountPaise),
      paymentStatus: memberPaymentStatus(s),
      refundStatus: memberRefundStatus(order, s),
    })),
    bookingStatus: groupBookingStatus(order),
    // The booking (order) exists only once everyone has paid.
    orderStatus: order.confirmedAt
      ? order.status === ORDER_STATUS.CONFIRMED
        ? 'CREATED'
        : 'CANCELLED'
      : 'NOT_CREATED',
    slotStatus:
      order.status === ORDER_STATUS.PENDING_SPLIT
        ? 'RESERVED'
        : order.status === ORDER_STATUS.CONFIRMED
          ? 'BOOKED'
          : 'AVAILABLE',
    refundInitiatedAmount: rupees(
      refunding.reduce((sum, s) => sum + (s.refundAmountPaise ?? s.amountPaise), 0),
    ),
    expiresAt: order.holdExpiresAt,
    confirmedAt: order.confirmedAt,
    cancelledAt: order.expiredAt ?? order.cancelledAt ?? null,
    cancelReason: order.cancelReason,
  };
}

/** The organizer's (or an admin's) view: contacts, links, payments and refunds per member. */
export function viewGroupDetails(order) {
  const status = viewGroupStatus(order);
  return {
    ...status,
    turfId: order.turfId,
    turfName: order.turfName,
    sport: order.sport,
    format: order.format,
    bookingDate: order.bookingDate,
    daySlot: order.daySlot,
    monthSlot: order.monthSlot,
    timeSlots: order.timeSlots,
    pricing: viewOrder(order).pricing,
    members: order.shares.map((s, i) => ({
      ...status.members[i],
      role: s.role,
      phone: s.phone,
      email: s.email,
      paymentLink: s.paymentLinkId
        ? { id: s.paymentLinkId, url: s.paymentLinkUrl, status: s.paymentLinkStatus }
        : null,
      payment:
        s.status === SHARE_STATUS.CAPTURED
          ? {
              paymentId: s.razorpayPaymentId,
              razorpayOrderId: s.razorpayOrderId,
              paidAt: s.capturedAt,
            }
          : null,
      lastFailure: s.status === SHARE_STATUS.FAILED ? s.failureReason : null,
      refund: viewRefund(order, s),
    })),
    createdAt: order.createdAt,
  };
}

/** Every refund of a closed order that is not complete yet (admin). */
function unfinishedRefunds(order) {
  return order.shares
    .filter(
      (s) => s.status === SHARE_STATUS.CAPTURED && memberRefundStatus(order, s) !== 'PROCESSED',
    )
    .map((s) => ({
      orderId: order.id,
      groupBookingId: order.splitGroupId ?? null,
      orderStatus: order.status,
      memberId: s.index + 1,
      name: s.name,
      cancelReason: order.cancelReason,
      ...viewRefund(order, s),
    }));
}

/**
 * Status reads ask Razorpay about an unpaid order (the webhook may be late or lost): at most
 * every 10 s per order (group bookings: 30 s, one call per unpaid member) and server.
 */
export const GATEWAY_SYNC_MS = 10_000;
const LINK_SYNC_MS = 30_000;
const lastGatewaySync = new Map();

/**
 * Unpaid order: asks Razorpay whether it was paid and applies what it says, exactly like the
 * webhook would (FULL: reconcile; SPLIT Checkout: reconcileShares; group: reconcileLinks).
 * Throttled, never throws. @returns {Promise<object>} the order, read again when checked
 */
async function syncWithGateway(order, log, now = new Date()) {
  if (!order || !PAYABLE_STATUSES.includes(order.status)) return order;
  const last = lastGatewaySync.get(order.id) ?? 0;
  const every = hasPaymentLinks(order) ? LINK_SYNC_MS : GATEWAY_SYNC_MS;
  if (now.getTime() - last < every) return order;
  lastGatewaySync.set(order.id, now.getTime());
  if (lastGatewaySync.size > 5000) lastGatewaySync.clear();
  try {
    if (order.paymentMode === PAYMENT_MODE.FULL) await orderLifecycle.reconcile(order.id, log);
    else if (!isLinkGroup(order)) await orderLifecycle.reconcileShares(order.id, log);
    // Payment Links: group bookings, and Split 'n Pay teammates.
    const fresh = hasPaymentLinks(order) ? await ordersRepository.findById(order.id) : null;
    if (fresh && PAYABLE_STATUSES.includes(fresh.status)) {
      await orderLifecycle.reconcileLinks(order.id, log);
    }
  } catch (err) {
    log.warn({ err, orderId: order.id }, 'Could not check an unpaid order with Razorpay');
    return order;
  }
  return (await ordersRepository.findById(order.id)) ?? order;
}

/** Tests: forget when orders were last checked with Razorpay. */
export function resetGatewaySync() {
  lastGatewaySync.clear();
}

async function findGroup(groupBookingId) {
  const order =
    (await ordersRepository.findBySplitGroupId(groupBookingId)) ??
    (/^[A-Za-z0-9]{10,64}$/.test(groupBookingId)
      ? await ordersRepository.findById(groupBookingId)
      : null);
  if (!order || !isLinkGroup(order)) throw new NotFoundError('Group booking not found');
  return order;
}

/**
 * The player's cart when it holds exactly this selection (same turf, day and slots): the
 * checkout was started from it, so its sport / format belong to this booking. Never throws.
 */
async function matchingCart(userUid, { turfId, monthSlot, timeSlots }, log) {
  const cart = await cartsRepository.findByUser(userUid).catch((err) => {
    log.warn({ err, userUid }, 'Could not read the cart for a checkout');
    return null;
  });
  if (!cart || cart.turfId !== turfId) return null;
  if (!isOnSlotDate(cart.monthSlot, parseMonthSlot(monthSlot))) return null;
  const same = (a, b) => a.every((label) => b.some((other) => sameSlotLabel(label, other)));
  return cart.timeSlots.length === timeSlots.length &&
    same(cart.timeSlots, timeSlots) &&
    same(timeSlots, cart.timeSlots)
    ? cart
    : null;
}

/**
 * The player starts a new checkout while an older unpaid FULL order of theirs is for some
 * of these slots (they pressed Back in the payment app, or the app was killed before it
 * could cancel). Razorpay is asked first: a captured payment confirms the old order (no second
 * payment), a payment still being processed is waited for, otherwise the old order is cancelled
 * so the player never ends up paying twice for the same slot.
 */
async function supersedeUnpaid(userUid, { turfId, monthSlot, timeSlots }, log, now) {
  const mine = await ordersRepository.listByUser(userUid);
  const overlapping = mine.filter(
    (o) =>
      o.paymentMode === PAYMENT_MODE.FULL &&
      PAYABLE_STATUSES.includes(o.status) &&
      o.turfId === turfId &&
      o.monthSlot === monthSlot &&
      o.timeSlots.some((label) => timeSlots.some((t) => sameSlotLabel(label, t))),
  );
  for (const old of overlapping) {
    const synced = await orderLifecycle.reconcile(old.id, log);
    if (synced.status === 'confirmed') {
      throw new ConflictError('You have already paid for these slots', { orderId: old.id });
    }
    if (synced.status === 'processing') {
      throw new ConflictError(
        'Your previous payment for these slots is still being processed. Please check again in a minute.',
        { orderId: old.id },
      );
    }
    // Razorpay could not say whether the old order was paid: it is not cancelled blindly.
    if (synced.status === 'unknown') {
      throw new BadGatewayError('Could not check your previous payment. Please try again.');
    }
    await orderLifecycle.close(old.id, {
      target: ORDER_STATUS.CANCELLED,
      reason: 'cancelled by player: replaced by a new checkout',
      now,
      log,
    });
  }
}

/** What the player asked for (the cart's discount choices): a repeat must ask the same. */
function discountRequestOf(sel) {
  return {
    couponCode: sel.couponCode ? String(sel.couponCode).trim().toUpperCase() : null,
    pointsToUse: Number.isInteger(sel.pointsToUse) ? sel.pointsToUse : null,
    redeemPoints: sel.redeemPoints === true,
  };
}

const sameRequest = (a, b) =>
  Boolean(a) &&
  Boolean(b) &&
  a.couponCode === b.couponCode &&
  a.pointsToUse === b.pointsToUse &&
  a.redeemPoints === b.redeemPoints;

/** What Razorpay Checkout needs for a FULL order (also returned again on a repeat). */
function fullCheckout(order) {
  const share = order.shares[0];
  const { keyId } = getGateway().checkoutParams({
    gatewayOrderId: share.razorpayOrderId,
    amountPaise: order.amountPaise,
    currency: order.currency,
  });
  const { fullName, email, phone } = order.raw.userDetails;
  return {
    orderId: order.id,
    razorpayOrderId: share.razorpayOrderId,
    amount: order.amountPaise, // paise, as Razorpay Checkout expects
    currency: order.currency,
    keyId,
    prefill: { name: fullName, email, contact: phone },
    holdExpiresAt: order.holdExpiresAt,
  };
}

/**
 * The player's unpaid FULL order for exactly these slots with the same discount request and
 * its hold still running: a double tap or retry of the same checkout. Null when none.
 */
function sameCheckout(mine, { turfId, monthSlot, timeSlots, request }, now) {
  return (
    mine.find(
      (o) =>
        o.paymentMode === PAYMENT_MODE.FULL &&
        PAYABLE_STATUSES.includes(o.status) &&
        o.holdExpiresAt.getTime() > now.getTime() &&
        o.turfId === turfId &&
        o.monthSlot === monthSlot &&
        sameSlots(o.timeSlots, timeSlots) &&
        sameRequest(o.raw.discountRequest, request),
    ) ?? null
  );
}

/** Organizer-chosen member amounts (rupees): each at least ₹1, adding up to the total exactly. */
function memberAmountsPaise(amounts, totalPaise) {
  const paise = amounts.map((rupees) => toPaise(rupees));
  const sum = paise.reduce((a, b) => a + b, 0);
  if (sum !== totalPaise) {
    throw new BadRequestError(
      `Member amounts add up to ₹${rupees(sum)} but the booking total is ₹${rupees(totalPaise)}`,
      { totalAmount: rupees(totalPaise), membersTotal: rupees(sum) },
    );
  }
  return paise;
}

/** Razorpay requires a payment link's expiry to be at least 15 minutes away. */
const LINK_MIN_EXPIRY_MS = 16 * 60_000;

/**
 * One Razorpay Payment Link per member in `indexes` (group booking: everyone; Split 'n Pay:
 * the teammates), all or none (if one cannot be created, the others are cancelled). Each link
 * carries the order id and member index (notes) and a unique reference_id, and expires at the
 * booking deadline.
 * @returns {Promise<Array<{ index: number, id: string, url: string, status: string }>>}
 */
async function createPaymentLinks({
  orderId,
  groupId,
  people,
  amounts,
  indexes = people.map((_, index) => index),
  turfName,
  sel,
  timeSlots,
  expiresAt,
  log,
  now,
}) {
  const expireBy = expiresAt.getTime() - now.getTime() >= LINK_MIN_EXPIRY_MS ? expiresAt : null;
  const callbackUrl = config.webApp.url ? `${config.webApp.url}/split-pay/${groupId}` : null;
  const settled = await Promise.allSettled(
    indexes.map((index) => {
      const person = people[index];
      return getGateway().createPaymentLink({
        amountPaise: amounts[index],
        reference: `${groupId}-${index + 1}`,
        description: `${turfName}, ${sel.daySlot ?? ''} ${sel.monthSlot}, ${timeSlots.join(', ')}: share ${index + 1} of ${people.length} (group ${groupId})`,
        customer: {
          name: person.name,
          contact: person.phone ? `+91${person.phone}` : undefined,
          email: person.email ?? undefined,
        },
        notes: {
          kind: 'order',
          orderId,
          shareIndex: String(index),
          groupBookingId: groupId,
          memberId: String(index + 1),
        },
        expiresAt: expireBy,
        callbackUrl,
        notify: config.payments.paymentLinkNotify,
      });
    }),
  );
  const created = settled
    .map((r, i) =>
      r.status === 'fulfilled'
        ? {
            index: indexes[i],
            id: r.value.id,
            url: r.value.url,
            status: r.value.status ?? 'created',
          }
        : null,
    )
    .filter(Boolean);
  const failed = settled.find((r) => r.status === 'rejected');
  if (failed) {
    log.error(
      { err: failed.reason, orderId, groupBookingId: groupId },
      'Payment link creation failed',
    );
    await cancelPaymentLinks(created, orderId, log);
    throw new BadGatewayError('Could not create the payment links. Please try again.');
  }
  for (const link of created) {
    if (!link.url) throw new BadGatewayError('Razorpay returned a payment link without a URL');
  }
  return created;
}

/** Best effort: links of a group booking that was never created. */
async function cancelPaymentLinks(links, orderId, log) {
  await Promise.allSettled(
    links.map((l) =>
      getGateway()
        .cancelPaymentLink(l.id)
        .catch((err) =>
          log.warn({ err, orderId, paymentLinkId: l.id }, 'Could not cancel a payment link'),
        ),
    ),
  );
}

/**
 * Opens an unpaid order (`pending_payment` / `pending_split`): prices the selection on the
 * server, creates the Razorpay order(s), then in ONE transaction re-checks the slots, writes
 * the temporary slot holds (SPLIT only; expire at holdExpiresAt), writes the order and reserves the
 * coupon / points. Nothing is booked or deducted until a verified payment confirms it.
 * Used by POST /api/orders.
 */
async function openOrder(userUid, sel, input, log, now) {
  const { turf, timeSlots } = sel;
  // Price on the server, exactly like the cart preview.
  const discountInput = {
    slotPrice: turf.price,
    slotCount: timeSlots.length,
    turfId: turf.id,
    pointsToUse: sel.pointsToUse ?? null,
    redeemPoints: sel.redeemPoints === true,
    now,
  };
  const loadInput = { userUid, couponCode: sel.couponCode ?? null };
  const quote = discounts.quote(await discounts.load(loadInput), discountInput);
  discounts.assertUsable(quote);
  const { pricing } = quote;
  if (pricing.total < 1) throw new BadRequestError('Booking amount must be at least ₹1');
  const amountPaise = toPaise(pricing.total);

  const mode = input.paymentMode === 'SPLIT' ? PAYMENT_MODE.SPLIT : PAYMENT_MODE.FULL;
  // Group booking: everyone pays a Payment Link. Split 'n Pay: the organizer pays in the app
  // (Checkout, manual capture), each teammate pays their own Razorpay Payment Link.
  const viaLinks = mode === PAYMENT_MODE.SPLIT && input.splitChannel === SPLIT_CHANNEL.PAYMENT_LINK;
  const teammateLinks = mode === PAYMENT_MODE.SPLIT && !viaLinks;
  const { fullName, email, phone } = input.userDetails;
  const people = [
    { role: 'organizer', name: fullName, phone, email, uid: userUid },
    ...(mode === PAYMENT_MODE.SPLIT ? input.participants : []).map((t) => ({
      role: 'teammate',
      name: t.name,
      phone: t.phone,
      email: t.email ?? null,
      uid: null,
    })),
  ];
  const amounts =
    mode !== PAYMENT_MODE.SPLIT
      ? [amountPaise]
      : input.memberAmounts
        ? memberAmountsPaise(input.memberAmounts, amountPaise)
        : splitSharesPaise(amountPaise, people.length);
  if (amounts.some((paise) => paise < 100)) {
    throw new BadRequestError('The amount is too small to split between this many people');
  }

  const orderId = ordersRepository.newId();
  const splitGroupId = viaLinks
    ? `GRP${randomBytes(5).toString('hex').toUpperCase()}`
    : mode === PAYMENT_MODE.SPLIT
      ? randomBytes(12).toString('hex')
      : null;
  const holdExpiresAt = new Date(now.getTime() + config.payments.holdMinutes * 60_000);
  const captureExpiresAt =
    mode === PAYMENT_MODE.SPLIT
      ? new Date(now.getTime() + config.payments.manualCaptureExpiryMinutes * 60_000)
      : holdExpiresAt;

  // Razorpay orders / payment links have no side effect until paid, so they are created
  // first. Payment links are cancelled again if the slots cannot be reserved.
  const linkIndexes = viaLinks
    ? people.map((_, index) => index)
    : teammateLinks
      ? people.map((_, index) => index).slice(1)
      : [];
  const links = linkIndexes.length
    ? await createPaymentLinks({
        orderId,
        groupId: splitGroupId,
        people,
        amounts,
        indexes: linkIndexes,
        turfName: turf.raw?.name ?? turf.name ?? sel.turfName ?? 'Turf',
        sel,
        timeSlots,
        expiresAt: holdExpiresAt,
        log,
        now,
      })
    : null;
  const checkoutIndexes = people.map((_, index) => index).filter((i) => !linkIndexes.includes(i));
  const razorpayOrders = new Map();
  try {
    await Promise.all(
      checkoutIndexes.map(async (index) => {
        const created = await getGateway().createOrder({
          amountPaise: amounts[index],
          reference: `ord_${orderId}_${index}`,
          notes: { kind: 'order', orderId, shareIndex: String(index), paymentMode: mode },
          // FULL and the organizer's share (index 0) are captured as soon as they succeed.
          // Teammates paying through Checkout stay manual: captured together once everyone
          // has paid (captureSplit), released if the group does not complete.
          capture: mode === PAYMENT_MODE.FULL || index === 0 ? 'automatic' : 'manual',
        });
        razorpayOrders.set(index, created);
      }),
    );
  } catch (err) {
    if (links) await cancelPaymentLinks(links, orderId, log);
    throw err;
  }
  const linkOf = (index) => links?.find((l) => l.index === index) ?? null;
  const shares = people.map((person, index) =>
    newShare({
      index,
      ...person,
      amountPaise: amounts[index],
      ...(linkOf(index)
        ? { paymentLink: linkOf(index) }
        : { razorpayOrderId: razorpayOrders.get(index).gatewayOrderId }),
    }),
  );

  const ref = holdRef.order(orderId);
  const at = now.toISOString();
  const splitLink = splitGroupId ? `${config.webApp.url ?? ''}/split-pay/${splitGroupId}` : null;
  const order = {
    userUid,
    cartId: sel.cartId ?? null,
    paymentMode: mode,
    status: mode === PAYMENT_MODE.FULL ? ORDER_STATUS.PENDING_PAYMENT : ORDER_STATUS.PENDING_SPLIT,
    open: true,
    turfId: turf.id,
    turfName: turf.raw?.name ?? turf.name ?? sel.turfName ?? '',
    sport: sel.sport ?? null,
    format: sel.format ?? null,
    bookingDate: sel.bookingDate ?? null,
    daySlot: sel.daySlot,
    monthSlot: sel.monthSlot,
    timeSlots,
    userDetails: { fullName, email, phone },
    pricing,
    amountPaise,
    currency: config.payments.currency,
    discountHoldRef: ref,
    discountRequest: discountRequestOf(sel),
    splitGroupId,
    splitLink,
    ...(mode === PAYMENT_MODE.SPLIT && {
      splitChannel: viaLinks ? SPLIT_CHANNEL.PAYMENT_LINK : SPLIT_CHANNEL.CHECKOUT,
    }),
    shares,
    razorpayOrderIds: checkoutIndexes.map((index) => razorpayOrders.get(index).gatewayOrderId),
    ...(links && { paymentLinkIds: links.map((l) => l.id) }),
    razorpayPaymentIds: [],
    captureState: null,
    captureStartedAt: null,
    holdExpiresAt: holdExpiresAt.toISOString(),
    captureExpiresAt: captureExpiresAt.toISOString(),
    confirmedAt: null,
    cancelledAt: null,
    cancelReason: null,
    expiredAt: null,
    failureReason: null,
    settlement: null,
    createdAt: at,
    updatedAt: at,
  };

  const discountWanted = wantsDiscount({
    couponCode: pricing.couponCode,
    pointsToUse: pricing.pointsToRedeem,
  });
  await runTransaction(async (tx) => {
    // Reads first: the slots, then the points account / coupon when a discount is used.
    // An active hold of another order counts as taken: one reservation per slot at a time.
    const existing = await bookingsRepository.listByTurf(turf.id, { tx });
    const ctx = discountWanted ? await discounts.load({ ...loadInput, tx }) : null;
    const taken = timeSlots.filter((label) => slotTaken(existing, sel.monthSlot, label));
    if (taken.length) {
      throw new ConflictError(`Already booked: ${taken.join(', ')}`, { unavailableSlots: taken });
    }
    if (ctx) {
      const exact = { ...discountInput, pointsToUse: pricing.pointsToRedeem, ref };
      discounts.assertUnchanged(quote, discounts.quote(ctx, { ...exact, redeemPoints: false }));
    }

    // The slots are held for the order until holdExpiresAt (FULL and SPLIT alike), so nobody
    // else can pay for them meanwhile. A hold stops blocking on its own at holdExpiresAt
    // (booking.model.js isHoldActive); closing the order (Checkout closed -> cancel, or
    // expiry) removes it, and confirming turns it into the bookings.
    await bookingsRepository.append(
      turf.id,
      timeSlots.map((timeSlot) => ({
        turfId: turf.id,
        timeSlot,
        daySlot: sel.daySlot,
        monthSlot: sel.monthSlot,
        userUid,
        status: BOOKING_STATUS.PENDING,
        paid: PAYOUT_STATUS.NOT_PAID,
        price: pricing.perSlot.price,
        commission: pricing.perSlot.commission,
        payout: pricing.perSlot.payout,
        transactionId: `order_${orderId}`,
        orderId,
        ...(splitGroupId && { splitGroupId }),
        holdExpiresAt: holdExpiresAt.toISOString(),
        bookingDate: Timestamp.fromDate(now),
        source: 'app',
      })),
      { tx },
    );
    await ordersRepository.create(orderId, order, { tx });
    // Reserved only: deducted / redeemed when the order is confirmed.
    if (ctx) await discounts.reserve(tx, ctx, { ref, pricing, expiresAt: holdExpiresAt, now });
  }).catch(async (err) => {
    if (links) await cancelPaymentLinks(links, orderId, log);
    throw err;
  });
  log.info({ orderId, mode, amountPaise, shares: shares.length }, 'Order created');
  // The cart stays (with this order in it, GET /api/cart pendingOrder) while the slots are
  // held; it is cleared when the booking is confirmed.
  await cartsRepository
    .keepUntil(userUid, { turfId: turf.id, monthSlot: sel.monthSlot }, captureExpiresAt)
    .catch((err) => log.warn({ err, orderId }, 'Could not keep the cart for the checkout'));

  const stored = await ordersRepository.findById(orderId);
  const { keyId } = getGateway().checkoutParams({
    gatewayOrderId: shares[0]?.razorpayOrderId ?? null,
    amountPaise,
    currency: order.currency,
  });
  const checkout =
    mode === PAYMENT_MODE.FULL
      ? fullCheckout(stored)
      : {
          orderId,
          splitGroupId,
          splitLink,
          currency: order.currency,
          keyId,
          holdExpiresAt: order.holdExpiresAt,
          participants: shares.map((s) => ({
            index: s.index,
            role: s.role,
            name: s.name,
            phone: s.phone,
            amount: rupees(s.amountPaise),
            amountPaise: s.amountPaise,
            // Organizer: Razorpay Checkout in the app. Teammates: their own Payment Link
            // (sent to them by WhatsApp + email).
            razorpayOrderId: s.razorpayOrderId,
            paymentLinkUrl: s.paymentLinkUrl ?? null,
          })),
        };
  if (viaLinks) {
    groupBookingLog.created(stored, log);
    // Each member's link by WhatsApp + email: not awaited, never fails the booking.
    runInBackground(orderNotifications.groupPaymentLinks(stored, log));
    return { order: viewOrder(stored), groupBooking: viewGroupDetails(stored) };
  }
  // Teammate invites (share, split breakdown, their Razorpay Payment Link, hold window): not
  // awaited, never fails the order.
  if (mode === PAYMENT_MODE.SPLIT) runInBackground(orderNotifications.splitCreated(stored, log));
  return { order: viewOrder(stored), checkout };
}

export const ordersService = {
  /**
   * @param {string} userUid caller (from the token)
   * @param {{ cartId?: string, userUid?: string, paymentMode: 'FULL' | 'SPLIT',
   *           userDetails: { fullName: string, email: string, phone: string },
   *           splitCount?: number, participants?: Array<{ name: string, phone: string, email?: string }> }} input
   */
  async create(userUid, input, log = logger, now = new Date()) {
    if (input.cartId && input.cartId !== userUid) {
      throw new ForbiddenError('This cart belongs to another user');
    }
    if (input.userUid && input.userUid !== userUid) {
      throw new ForbiddenError('userUid does not match the logged-in user');
    }
    const cart = await cartsRepository.findByUser(userUid);
    if (!cart) throw new NotFoundError('Your cart is empty');
    if (cart.expiresAt && cart.expiresAt.getTime() <= now.getTime()) {
      await cartsRepository.delete(userUid);
      throw new GoneError('Your cart has expired. Please choose your slots again.');
    }
    const turf = bookableTurf(await turfsRepository.findById(cart.turfId));
    const timeSlots = cart.timeSlots;

    const mode = input.paymentMode === 'SPLIT' ? PAYMENT_MODE.SPLIT : PAYMENT_MODE.FULL;
    const key = {
      turfId: turf.id,
      monthSlot: cart.monthSlot,
      timeSlots,
      request: discountRequestOf(cart),
    };
    const resume = (order) => {
      log.info({ orderId: order.id }, 'Same checkout again: returning the unpaid order');
      return { order: viewOrder(order), checkout: fullCheckout(order), resumed: true };
    };

    // Double tap / retry of the same FULL checkout: the same order and Razorpay order.
    const mine = await ordersRepository.listByUser(userUid);
    const same = mode === PAYMENT_MODE.FULL ? sameCheckout(mine, key, now) : null;
    if (same) return resume(same);

    // A split for these slots is already collecting: one at a time.
    const waiting = mine.find(
      (o) =>
        o.paymentMode === PAYMENT_MODE.SPLIT &&
        PAYABLE_STATUSES.includes(o.status) &&
        o.holdExpiresAt.getTime() > now.getTime() &&
        o.turfId === turf.id &&
        o.monthSlot === cart.monthSlot &&
        sameSlots(o.timeSlots, timeSlots),
    );
    if (waiting) {
      throw new ConflictError('You already have an order waiting for payment for these slots', {
        orderId: waiting.id,
        holdExpiresAt: waiting.holdExpiresAt,
      });
    }
    // An unpaid FULL checkout of the player's for some of these slots (another selection or
    // discount, or they switch to a split) holds them: Razorpay is asked, then it is replaced.
    await supersedeUnpaid(userUid, key, log, now);

    try {
      return await openOrder(
        userUid,
        {
          turf,
          timeSlots,
          cartId: cart.id,
          turfName: cart.turfName,
          sport: cart.sport,
          format: cart.format,
          bookingDate: cart.bookingDate,
          daySlot: cart.daySlot,
          monthSlot: cart.monthSlot,
          couponCode: cart.couponCode,
          pointsToUse: cart.pointsToUse,
          redeemPoints: cart.redeemPoints === true,
        },
        input,
        log,
        now,
      );
    } catch (err) {
      // Two taps at once: the other one created the order first and holds the slots.
      if (!(err instanceof ConflictError && err.details?.unavailableSlots)) throw err;
      const latest = await ordersRepository.listByUser(userUid);
      const winner = mode === PAYMENT_MODE.FULL ? sameCheckout(latest, key, now) : null;
      if (winner) return resume(winner);
      const own = latest.find(
        (o) =>
          PAYABLE_STATUSES.includes(o.status) &&
          o.holdExpiresAt.getTime() > now.getTime() &&
          o.turfId === turf.id &&
          o.monthSlot === cart.monthSlot &&
          sameSlots(o.timeSlots, timeSlots),
      );
      if (own) {
        throw new ConflictError('You already have an order waiting for payment for these slots', {
          orderId: own.id,
          holdExpiresAt: own.holdExpiresAt,
        });
      }
      throw err;
    }
  },

  /**
   * The caller's orders, newest first. Unpaid ones are first checked with Razorpay (a payment
   * whose webhook is late or lost is applied, throttled), and due ones are expired. Only
   * orders that were paid are listed unless `includeUnpaid` (checkouts in progress,
   * cancelled from the payment screen or expired are not orders).
   */
  async list(userUid, log = logger, { includeUnpaid = false } = {}) {
    await ordersService.syncUnpaid(userUid, log);
    await orderExpiry.sweep({ userUid, log });
    const orders = await ordersRepository.listByUser(userUid, { limit: 50 });
    return orders
      .filter((o) => includeUnpaid || isPaidOrder(o))
      .slice(0, 20)
      .map((o) => viewOrder(o));
  },

  /**
   * Applies what Razorpay says about the player's unpaid orders (syncWithGateway). Never
   * throws. @returns {Promise<number>} how many orders were confirmed
   */
  async syncUnpaid(userUid, log = logger, now = new Date()) {
    let confirmed = 0;
    try {
      const unpaid = (await ordersRepository.listByUser(userUid)).filter(
        (o) => o.open && PAYABLE_STATUSES.includes(o.status),
      );
      for (const order of unpaid) {
        const fresh = await syncWithGateway(order, log, now);
        if (fresh.status === ORDER_STATUS.CONFIRMED) confirmed += 1;
      }
    } catch (err) {
      log.warn({ err, userUid }, 'Could not sync the unpaid orders');
    }
    return confirmed;
  },

  /**
   * GET /api/orders/:orderId: what the app polls after Checkout (there is no verify call).
   * Unpaid: Razorpay is asked first (throttled), so a late webhook never leaves it waiting.
   */
  async get(orderId, auth, log = logger, now = new Date()) {
    const found = await ordersRepository.findById(orderId);
    assertOwner(found, auth);
    const order = await syncWithGateway(found, log, now);
    const view = viewOrder(await orderExpiry.refresh(order, log, now));
    return { ...view, notifications: await notificationStatus(orderId, log) };
  },

  /** The public split pay page: everyone's share and Razorpay order (to pay one share). */
  async getSplitGroup(splitGroupId, auth, log = logger) {
    const found = await ordersRepository.findBySplitGroupId(splitGroupId);
    if (!found) throw new NotFoundError('Split group not found');
    // Teammates poll this after paying their share: Razorpay is asked first (throttled).
    const order = await orderExpiry.refresh(await syncWithGateway(found, log), log);
    const participant =
      Boolean(auth) &&
      (auth.uid === order.userUid ||
        auth.isAdmin ||
        order.shares.some((s) => s.uid && s.uid === auth.uid));
    return {
      order: viewOrder(order, { publicView: !participant }),
      keyId: getGateway().checkoutParams({}).keyId,
    };
  },

  /**
   * DELETE /orders/:id. Unpaid: frees the slots, drops the reservations, leaves authorized
   * split shares uncaptured (Razorpay voids them) and refunds captured ones. Confirmed: only
   * before the day of play; full refund and the points / coupon are given back.
   *
   * Unpaid FULL (the app calls this when Checkout is closed or fails): closing Checkout does
   * not prove nothing was paid, so Razorpay is asked first. Captured -> the booking is
   * confirmed instead (result "confirmed"); authorized -> 409 (Razorpay is about to capture
   * it, poll the order); Razorpay unreachable -> 502 and nothing changes (the hold ends at
   * holdExpiresAt anyway); nothing paid -> cancelled, the slots are free at once.
   */
  async cancel(orderId, auth, { reason } = {}, log = logger, now = new Date()) {
    let order = await ordersRepository.findById(orderId);
    assertOwner(order, auth);
    if (order.paymentMode === PAYMENT_MODE.FULL && PAYABLE_STATUSES.includes(order.status)) {
      const synced = await orderLifecycle.reconcile(orderId, log);
      if (synced.status === 'processing') {
        throw new ConflictError(
          'Your payment is being processed. Please check the booking again in a minute.',
          { orderId },
        );
      }
      if (synced.status === 'unknown') {
        throw new BadGatewayError('Could not check the payment with Razorpay. Please try again.');
      }
      order = await ordersRepository.findById(orderId);
      // Paid after all: the booking stands (or was refunded if the slot was lost meanwhile).
      if (!PAYABLE_STATUSES.includes(order.status)) {
        return { result: order.status, order: viewOrder(order) };
      }
    }
    if (CLOSED_STATUSES.includes(order.status)) {
      return { result: 'already_closed', order: viewOrder(order) };
    }
    if (order.status === ORDER_STATUS.CONFIRMED) {
      const date = playDate(order);
      if (!date || date <= todayInIndia(now)) {
        throw new ConflictError('A confirmed booking can only be cancelled before the day of play');
      }
    }
    const by = auth.uid === order.userUid ? 'player' : 'admin';
    const outcome = await orderLifecycle.close(orderId, {
      target: ORDER_STATUS.CANCELLED,
      reason: reason ? `cancelled by ${by}: ${reason}` : `cancelled by ${by}`,
      allowConfirmed: true,
      now,
      log,
    });
    const fresh = await ordersRepository.findById(orderId);
    return { result: outcome.status, order: viewOrder(fresh) };
  },

  /**
   * POST /api/orders/group: a group booking. Every member (the organizer first) pays their
   * own share through a Razorpay Payment Link sent by WhatsApp + email; the slots are
   * reserved until the deadline (BOOKING_HOLD_MINUTES) and booked only when everyone paid.
   * The selection is the body's (turfId, timeSlots, date / daySlot + monthSlot, sport,
   * format) or, without turfId, the caller's cart.
   * @param {{ members: Array<{ name: string, phone: string, email: string, amount?: number }>,
   *   turfId?: string, timeSlots?: string[], date?: string, daySlot?: string, monthSlot?: string,
   *   sport?: string | null, format?: string | null, couponCode?: string | null,
   *   pointsToUse?: number, redeemPoints?: boolean }} input
   */
  async createGroup(userUid, input, log = logger, now = new Date()) {
    let sel;
    if (input.turfId) {
      const { daySlot, monthSlot } = resolveSlotDay(input);
      const timeSlots = [...new Set(input.timeSlots)];
      const turf = bookableTurf(await turfsRepository.findById(input.turfId));
      const cart = await matchingCart(userUid, { turfId: turf.id, monthSlot, timeSlots }, log);
      sel = {
        turf,
        timeSlots,
        cartId: cart?.id ?? null,
        turfName: cart?.turfName,
        sport: matchTurfOption(input.sport ?? cart?.sport, turf.sport, 'sport'),
        format: matchTurfOption(input.format ?? cart?.format, turf.formats, 'format'),
        bookingDate: input.date ?? cart?.bookingDate ?? null,
        daySlot,
        monthSlot,
        couponCode: input.couponCode ?? null,
        pointsToUse: input.pointsToUse ?? null,
        redeemPoints: input.redeemPoints === true,
      };
    } else {
      const cart = await cartsRepository.findByUser(userUid);
      if (!cart) throw new NotFoundError('Your cart is empty');
      if (cart.expiresAt && cart.expiresAt.getTime() <= now.getTime()) {
        await cartsRepository.delete(userUid);
        throw new GoneError('Your cart has expired. Please choose your slots again.');
      }
      sel = {
        turf: bookableTurf(await turfsRepository.findById(cart.turfId)),
        timeSlots: cart.timeSlots,
        cartId: cart.id,
        turfName: cart.turfName,
        sport: cart.sport,
        format: cart.format,
        bookingDate: cart.bookingDate,
        daySlot: cart.daySlot,
        monthSlot: cart.monthSlot,
        couponCode: input.couponCode ?? cart.couponCode,
        pointsToUse: input.pointsToUse ?? cart.pointsToUse,
        redeemPoints: input.redeemPoints ?? cart.redeemPoints === true,
      };
    }

    const mine = await ordersRepository.listByUser(userUid);
    const waiting = mine.find(
      (o) =>
        o.paymentMode === PAYMENT_MODE.SPLIT &&
        PAYABLE_STATUSES.includes(o.status) &&
        o.holdExpiresAt.getTime() > now.getTime() &&
        o.turfId === sel.turf.id &&
        o.monthSlot === sel.monthSlot &&
        o.timeSlots.some((label) => sel.timeSlots.some((t) => sameSlotLabel(label, t))),
    );
    if (waiting) {
      throw new ConflictError(
        'You already have a group booking waiting for payment for these slots',
        {
          groupBookingId: waiting.splitGroupId,
          orderId: waiting.id,
          expiresAt: waiting.holdExpiresAt,
        },
      );
    }
    // The organizer switched from paying in full: their unpaid checkout for these slots goes.
    await supersedeUnpaid(
      userUid,
      { turfId: sel.turf.id, monthSlot: sel.monthSlot, timeSlots: sel.timeSlots },
      log,
      now,
    );

    const [organizer, ...others] = input.members;
    const custom = input.members.every((m) => m.amount !== undefined);
    return openOrder(
      userUid,
      sel,
      {
        paymentMode: 'SPLIT',
        splitChannel: SPLIT_CHANNEL.PAYMENT_LINK,
        userDetails: { fullName: organizer.name, email: organizer.email, phone: organizer.phone },
        participants: others,
        ...(custom && { memberAmounts: input.members.map((m) => m.amount) }),
      },
      log,
      now,
    );
  },

  /** GET /api/orders/group/:id/status. Unpaid links are checked with Razorpay (throttled). */
  async groupStatus(groupBookingId, log = logger, now = new Date()) {
    const order = await syncWithGateway(await findGroup(groupBookingId), log, now);
    return viewGroupStatus(await orderExpiry.refresh(order, log, now));
  },

  /** GET /api/orders/group/:id: organizer or admin. */
  async groupDetails(groupBookingId, auth, log = logger) {
    const found = await findGroup(groupBookingId);
    assertOwner(found, auth);
    const order = await orderExpiry.refresh(await syncWithGateway(found, log), log);
    return {
      ...viewGroupDetails(order),
      notifications: await notificationStatus(order.id, log),
    };
  },

  /** POST /api/orders/group/:id/cancel: the organizer gives up; captured shares are refunded. */
  async cancelGroup(groupBookingId, auth, { reason } = {}, log = logger, now = new Date()) {
    const found = await findGroup(groupBookingId);
    const { result } = await ordersService.cancel(found.id, auth, { reason }, log, now);
    return { result, groupBooking: viewGroupDetails(await ordersRepository.findById(found.id)) };
  },

  /**
   * GET /api/orders/group/:id/refunds: each member's refund. Initiated refunds are checked
   * with Razorpay first (at most every REFUND_STATUS_CHECK_MINUTES).
   */
  async groupRefunds(groupBookingId, auth, log = logger) {
    const found = await findGroup(groupBookingId);
    assertOwner(found, auth);
    await orderLifecycle.reconcileRefunds(found.id, { log });
    const order = await ordersRepository.findById(found.id);
    const members = order.shares.map((s) => ({
      memberId: s.index + 1,
      name: s.name,
      amount: rupees(s.amountPaise),
      paymentStatus: memberPaymentStatus(s),
      ...viewRefund(order, s),
    }));
    const sum = (status) =>
      rupees(
        order.shares
          .filter((s) => status.includes(memberRefundStatus(order, s)))
          .reduce((total, s) => total + (s.refundAmountPaise ?? s.amountPaise), 0),
      );
    return {
      groupBookingId: order.splitGroupId,
      orderId: order.id,
      bookingStatus: groupBookingStatus(order),
      totalRefund: sum(['PENDING', 'INITIATED', 'PROCESSED', 'FAILED']),
      initiatedAmount: sum(['INITIATED', 'PROCESSED']),
      processedAmount: sum(['PROCESSED']),
      members,
    };
  },

  /**
   * Admin: refunds of closed orders that are not complete yet (pending, initiated, failed);
   * `needsAttention` marks the ones automatic retries gave up on.
   */
  async refundsNeedingAction({ attentionOnly = false } = {}) {
    const orders = await ordersRepository.listByStatus(ORDER_STATUS.REFUND_INITIATED);
    const refunds = orders
      .flatMap(unfinishedRefunds)
      .filter((r) => !attentionOnly || r.needsAttention);
    return {
      refunds,
      needsAttention: refunds.filter((r) => r.needsAttention).length,
    };
  },

  /** Admin: request the order's unfinished refunds again and check them with Razorpay now. */
  async retryRefunds(orderId, log = logger) {
    const order = await ordersRepository.findById(orderId);
    if (!order) throw new NotFoundError('Order not found');
    const result = await orderLifecycle.retryRefunds(orderId, log);
    const fresh = await ordersRepository.findById(orderId);
    return {
      ...result,
      status: fresh.status,
      refunds: fresh.shares
        .filter((s) => s.status === SHARE_STATUS.CAPTURED)
        .map((s) => ({ memberId: s.index + 1, name: s.name, ...viewRefund(fresh, s) })),
    };
  },
};
