/**
 * Order state machine (see order.model.js for the diagram). Every entry point is idempotent:
 * Razorpay retries webhooks, status reads ask Razorpay when a webhook is late (reconcile,
 * reconcileShares, reconcileLinks) and the sweeper re-runs unfinished work, so the same
 * payment can be reported several times and in any order. Apps never report a payment
 * themselves (there is no verify call): only Razorpay's data completes one.
 *
 *   paymentAuthorized  FULL: notes the payment (Razorpay captures it automatically).
 *                      SPLIT: the share becomes "authorized" (NOT captured). When every share is
 *                      authorized inside the hold, captureSplit() captures them all.
 *   paymentCaptured    FULL: confirms the booking. SPLIT: marks the share captured (the server's
 *                      own capture, reported back) and confirms when all are captured.
 *   paymentFailed      marks the share / attempt failed. No refund (nothing was taken; a bank
 *                      debit is reversed by Razorpay / the bank), the hold stays for a retry.
 *   refundEvent        refund.processed / refund.failed bookkeeping (reconcileRefunds asks
 *                      Razorpay when the webhook is late or lost).
 *   late payment       captured after the order was closed (cancelled, expired): refunded in
 *                      full; SPLIT authorized after the hold (Razorpay's payment time), on a
 *                      closed order, twice or for the wrong amount: released (below). The payer
 *                      is told either way (latePayment).
 *   close              cancel (player) or expire (hold over): frees the slots, drops or reverts
 *                      the points / coupon, releases authorized shares (below), cancels unpaid
 *                      payment links and refunds captured shares.
 *   releaseAuthorized  SPLIT: an authorized payment the order will not use (`uncapturedPaymentIds`)
 *                      is captured and refunded at once. Razorpay has no "void" call: left
 *                      alone it only refunds an uncaptured payment days later, with the money
 *                      blocked meanwhile. Retried by the sweeper until done.
 *   reconcileLinks     group bookings: asks Razorpay whether unpaid members' links were paid.
 *
 * Refunds (refundShares) are claimed in a transaction before Razorpay is called and Razorpay
 * is asked for the payment's existing refunds first, so a refund is never requested twice for
 * the same payment, even when the timeout, a webhook and the sweeper run at the same time or
 * the server stops half-way. A refund is "initiated" when Razorpay accepts it and "processed"
 * only when Razorpay says so (refund.processed webhook, or reconcileRefunds). Failed refund
 * requests are retried with a backoff (maxRefundAttempts); after that they wait for an admin
 * (GET /api/orders/admin/refunds).
 *
 * Loyalty points and the coupon are only RESERVED until the order is confirmed; they are
 * deducted / redeemed in the same transaction that confirms the bookings (confirmInTx).
 */
import { Timestamp } from 'firebase-admin/firestore';

import { config } from '#src/config/index.js';
import { runInBackground } from '#src/core/background.js';
import { runTransaction } from '#src/core/db/transaction.js';
import { ConflictError } from '#src/core/errors/index.js';
import { logger } from '#src/core/logger.js';
import {
  BOOKING_STATUS,
  PAYOUT_STATUS,
  normalizeBooking,
} from '#src/modules/bookings/booking.model.js';
import { bookingsRepository } from '#src/modules/bookings/bookings.repository.js';
import { cartsRepository } from '#src/modules/cart/carts.repository.js';
import { couponsRepository } from '#src/modules/coupons/coupons.repository.js';
import { LOYALTY_TYPE } from '#src/modules/loyalty/loyalty.model.js';
import { loyaltyRepository } from '#src/modules/loyalty/loyalty.repository.js';
import { bookingCreditId } from '#src/modules/loyalty/loyalty.service.js';
import { bookingNotifications } from '#src/modules/notifications/booking-notifications.js';
import { orderNotifications } from '#src/modules/notifications/order-notifications.js';
import { slotTaken } from '#src/modules/payments/booking-slots.js';
import { discounts } from '#src/modules/payments/discounts.js';
import { pruneHolds } from '#src/modules/payments/holds.js';
import { getGateway } from '#src/modules/payments/gateways/index.js';
import { ledgerRepository } from '#src/modules/payments/ledger.repository.js';
import { refundPayment } from '#src/modules/payments/refunds.js';

import { groupBookingLog } from './group-booking-log.js';
import { diffEntries } from './order-ledger.js';
import {
  CAPTURE_STATE,
  CLOSED_STATUSES,
  ORDER_STATUS,
  PAYABLE_STATUSES,
  PAYMENT_MODE,
  REFUND_STATUS,
  SHARE_STATUS,
  hasPaymentLinks,
  isLinkGroup,
} from './order.model.js';
import { ordersRepository } from './orders.repository.js';

/**
 * Writes an order change read in the same transaction (`before`), and the ledger entries the
 * change adds (order-ledger.js) in that transaction too.
 */
async function saveOrder(before, patch, { tx }) {
  await ordersRepository.update(before.id, patch, { tx });
  const entries = diffEntries(before.id, before.raw, { ...before.raw, ...patch });
  if (entries.length) await ledgerRepository.append(entries, { tx });
}

/** Raised inside a confirm transaction when a slot was taken by someone else. */
class SlotTakenSignal extends Error {}

/** Tunables (tests shorten the delays). */
export const lifecycleSettings = {
  captureRetryDelaysMs: [0, 1000, 3000], // 3 attempts per share per capture run
  staleCaptureClaimMs: 2 * 60_000, // a capture run that crashed is retried after this
  maxRefundAttempts: 5,
  // Wait before refund attempt n+1 after attempt n failed (Razorpay down, network).
  refundRetryBackoffMs: [0, 60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000],
  staleRefundClaimMs: 2 * 60_000, // a refund run that crashed is retried after this
};

const PAID = [SHARE_STATUS.AUTHORIZED, SHARE_STATUS.CAPTURED];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const isFull = (order) => order.paymentMode === PAYMENT_MODE.FULL;
const addId = (list, id) => (!id || list.includes(id) ? list : [...list, id]);
const rupees = (paise) => Math.round(paise) / 100;

const isOwnHold = (orderId) => (raw) =>
  raw?.orderId === orderId && raw?.status === BOOKING_STATUS.PENDING;

function captureClaimActive(order, now) {
  return (
    order.captureState === CAPTURE_STATE.IN_PROGRESS &&
    Boolean(order.captureStartedAt) &&
    now.getTime() - order.captureStartedAt.getTime() < lifecycleSettings.staleCaptureClaimMs
  );
}

const allSharesPaid = (shares) => shares.every((s) => PAID.includes(s.status));
const allCaptured = (shares) => shares.every((s) => s.status === SHARE_STATUS.CAPTURED);
/** A captured share with no refund at Razorpay yet (never requested, or the last one failed). */
const needsRefund = (s) =>
  s.status === SHARE_STATUS.CAPTURED &&
  Boolean(s.razorpayPaymentId) &&
  !s.refundId &&
  ![REFUND_STATUS.INITIATED, REFUND_STATUS.PROCESSED].includes(s.refundStatus);

/** needsRefund, and no other run is refunding it, and the retry backoff has passed. */
function refundDue(s, now) {
  if (!needsRefund(s)) return false;
  const attempts = s.refundAttempts ?? 0;
  if (attempts >= lifecycleSettings.maxRefundAttempts) return false;
  const last = s.refundClaimedAt ? Date.parse(s.refundClaimedAt) : NaN;
  if (Number.isNaN(last)) return true;
  const since = now.getTime() - last;
  if (s.refundStatus === REFUND_STATUS.PENDING && since < lifecycleSettings.staleRefundClaimMs) {
    return false; // another run is sending this refund right now
  }
  const backoff = lifecycleSettings.refundRetryBackoffMs;
  return since >= (backoff[Math.min(attempts, backoff.length - 1)] ?? 0);
}

/** A refund that still needs work: to request, retry, or confirm with Razorpay. */
const refundUnfinished = (s) =>
  s.status === SHARE_STATUS.CAPTURED &&
  s.refundStatus !== REFUND_STATUS.PROCESSED &&
  (s.refundStatus === REFUND_STATUS.INITIATED ||
    (s.refundAttempts ?? 0) < lifecycleSettings.maxRefundAttempts);

/**
 * Refund status of one member, as shown to people:
 *   NOT_REQUIRED nothing was captured (or the booking stands), PENDING waiting to be sent or
 *   being retried, INITIATED accepted by Razorpay, PROCESSED completed (Razorpay said so),
 *   FAILED the last request failed (retried automatically until maxRefundAttempts, then an
 *   admin has to act: needsAttention).
 */
export function memberRefundStatus(order, share) {
  if (share.status !== SHARE_STATUS.CAPTURED) return 'NOT_REQUIRED';
  if (share.refundStatus === REFUND_STATUS.PROCESSED) return 'PROCESSED';
  if (share.refundStatus === REFUND_STATUS.INITIATED || share.refundId) return 'INITIATED';
  if (share.refundStatus === REFUND_STATUS.FAILED) return 'FAILED';
  return CLOSED_STATUSES.includes(order.status) ? 'PENDING' : 'NOT_REQUIRED';
}

/** A refund the automatic retries gave up on: an admin must retry it or refund by hand. */
export const refundNeedsAttention = (share) =>
  share.status === SHARE_STATUS.CAPTURED &&
  share.refundStatus !== REFUND_STATUS.PROCESSED &&
  share.refundStatus !== REFUND_STATUS.INITIATED &&
  !share.refundId &&
  (share.refundAttempts ?? 0) >= lifecycleSettings.maxRefundAttempts;

/** Group bookings: the payment was made before the deadline (paidAt = Razorpay's time). */
const onTime = (order, paidAt) => paidAt.getTime() <= order.holdExpiresAt.getTime();

/**
 * Every Payment Link share (group bookings: everyone; Split 'n Pay: the teammates) was paid
 * before the deadline. Links capture at once, so a late link payment can never count.
 * (Checkout shares are judged when authorized: a late one never becomes the share's payment.)
 */
function linkPaymentsOnTime(order, shares) {
  // An auto-captured Checkout share (the organizer's) paid late is marked when captured.
  if (shares.some((s) => s.paidLate)) return false;
  return shares
    .filter((s) => s.paymentLinkId)
    .every(
      (s) =>
        s.status === SHARE_STATUS.CAPTURED &&
        (!s.capturedAt || onTime(order, new Date(s.capturedAt))),
    );
}
const refundsDone = (shares) =>
  shares
    .filter((s) => s.status === SHARE_STATUS.CAPTURED)
    .every((s) => s.refundStatus === REFUND_STATUS.PROCESSED);

/**
 * SPLIT: everyone authorized in time, so the sweeper should keep capturing rather than expire
 * the order, until Razorpay's manual capture window ends.
 */
export function captureStillPossible(order, now = new Date()) {
  return (
    !isFull(order) &&
    order.status === ORDER_STATUS.PENDING_SPLIT &&
    allSharesPaid(order.raw.shares) &&
    linkPaymentsOnTime(order, order.raw.shares) &&
    now.getTime() < order.captureExpiresAt.getTime()
  );
}

/** SPLIT capture the sweeper should (re)start: never started, crashed, or partly failed. */
export function captureRetryDue(order, now = new Date()) {
  return captureStillPossible(order, now) && !captureClaimActive(order, now);
}

/** Merges capture results ({ captured, attempts, error?, paymentId?, amountPaise? }) into shares. */
function applyCaptureResults(shares, results, now) {
  const at = now.toISOString();
  return shares.map((s) => {
    const r = results?.get(s.index);
    if (!r) return s;
    const paidAt = r.paidAt ? r.paidAt.toISOString() : at;
    const withPayment = r.paymentId
      ? {
          razorpayPaymentId: r.paymentId,
          ...(r.razorpayOrderId && !s.razorpayOrderId && { razorpayOrderId: r.razorpayOrderId }),
          authorizedAmountPaise: s.authorizedAmountPaise ?? r.amountPaise ?? s.amountPaise,
          authorizedAt: s.authorizedAt ?? paidAt,
          ...(s.paymentLinkId && { paymentLinkStatus: 'paid' }),
        }
      : {};
    return r.captured
      ? {
          ...s,
          ...withPayment,
          status: SHARE_STATUS.CAPTURED,
          capturedAt: s.capturedAt ?? paidAt,
          captureAttempts: s.captureAttempts + (r.attempts ?? 0),
          captureError: null,
        }
      : {
          ...s,
          captureAttempts: s.captureAttempts + (r.attempts ?? 0),
          captureError: r.error ?? 'capture failed',
        };
  });
}

/**
 * Inside a transaction whose only earlier operation was reading the order: turns the slot
 * holds into confirmed bookings, deducts the reserved points, redeems the coupon, credits the
 * booking points (FULL, like the old checkout) and marks the order confirmed.
 * Throws SlotTakenSignal when a slot went to someone else.
 */
async function confirmInTx(tx, order, { shares, paymentId, now, log, captureState = null }) {
  const pricing = order.raw.pricing;
  const ref = order.raw.discountHoldRef;
  const full = isFull(order);
  // Reads first.
  const ctx = await discounts.load({
    userUid: order.userUid,
    couponCode: pricing.couponCode ?? null,
    tx,
    withRedemptions: false,
  });
  const creditId = full ? bookingCreditId(paymentId) : null;
  const alreadyCredited = creditId
    ? await loyaltyRepository.findHistoryEntry(creditId, { tx })
    : null;

  const perSlot = pricing.perSlot ?? { price: rupees(order.amountPaise), commission: 0, payout: 0 };
  const own = isOwnHold(order.id);
  let confirmed = [];
  await bookingsRepository.replace(
    order.turfId,
    (stored) => {
      const bookings = stored.map((raw) => normalizeBooking(raw, order.turfId));
      for (const label of order.timeSlots) {
        if (slotTaken(bookings, order.monthSlot, label, (b) => own(b.raw))) {
          throw new SlotTakenSignal();
        }
      }
      confirmed = order.timeSlots.map((timeSlot) => ({
        turfId: order.turfId,
        timeSlot,
        daySlot: order.daySlot,
        monthSlot: order.monthSlot,
        userUid: order.userUid,
        status: BOOKING_STATUS.CONFIRMED,
        paid: PAYOUT_STATUS.NOT_PAID,
        price: perSlot.price,
        commission: perSlot.commission,
        payout: perSlot.payout,
        transactionId: paymentId,
        orderId: order.id,
        paymentMode: order.paymentMode,
        ...(!full && { splitGroupId: order.splitGroupId }),
        userDetails: {
          name: order.raw.userDetails.fullName,
          email: order.raw.userDetails.email,
          phone: order.raw.userDetails.phone,
        },
        bookingDate: Timestamp.now(),
        source: 'app',
      }));
      return [...stored.filter((raw) => !own(raw)), ...confirmed];
    },
    { tx },
  );

  const pointsToRedeem = pricing.pointsToRedeem ?? 0;
  const { redeemed, credited } = await discounts.settleLoyalty(tx, ctx, {
    ref,
    redeem: pointsToRedeem,
    credit:
      full && !alreadyCredited ? order.timeSlots.length * config.loyalty.pointsPerBookedSlot : 0,
    now,
  });
  await discounts.settleCoupon(tx, ctx, {
    ref,
    discount: pricing.couponDiscount ?? 0,
    turfId: order.turfId,
    paymentId,
    now,
    log,
  });
  if (redeemed) {
    await loyaltyRepository.addHistory(
      {
        userId: order.userUid,
        amount: redeemed,
        type: LOYALTY_TYPE.DEBIT,
        reason: 'Redeemed for discount',
        transactionId: paymentId,
        context: { orderId: order.id },
      },
      { id: `orderRedeem_${order.id}`, tx },
    );
  }
  if (credited) {
    await loyaltyRepository.addHistory(
      {
        userId: order.userUid,
        amount: credited,
        type: LOYALTY_TYPE.CREDIT,
        reason: 'Turf booking',
        transactionId: paymentId,
        context: { orderId: order.id },
      },
      { id: creditId, tx },
    );
  }
  if (redeemed < pointsToRedeem) {
    log.warn(
      { orderId: order.id, pointsToRedeem, redeemed },
      'Player had fewer points than the discount used',
    );
  }

  const at = now.toISOString();
  await saveOrder(
    order,
    {
      status: ORDER_STATUS.CONFIRMED,
      open: false,
      shares,
      razorpayPaymentIds: shares.reduce(
        (ids, s) => addId(ids, s.razorpayPaymentId),
        order.raw.razorpayPaymentIds,
      ),
      captureState,
      confirmedAt: at,
      failureReason: null,
      settlement: {
        paymentId,
        pointsRedeemed: redeemed,
        pointsCredited: credited,
        couponCode: ctx.code && ctx.coupon ? ctx.code : null,
        couponDiscount: ctx.code && ctx.coupon ? (pricing.couponDiscount ?? 0) : 0,
        reverted: false,
      },
      updatedAt: at,
    },
    { tx },
  );
  return confirmed;
}

/**
 * After a confirmation: clear the cart, notify the players (WhatsApp + email, tracked per
 * person) and the turf owner. Never throws, never awaited.
 */
function afterConfirmed(order, paymentId, log) {
  runInBackground(
    cartsRepository
      .deleteIfFor(order.userUid, { turfId: order.turfId, monthSlot: order.monthSlot })
      .catch((err) =>
        log.warn({ err, orderId: order.id }, 'Could not clear the cart after payment'),
      ),
  );
  runInBackground(orderNotifications.confirmed(order, log));
  runInBackground(orderNotifications.ownerBooked(order, log));
  runInBackground(
    bookingNotifications.bookingConfirmed(
      {
        turfId: order.turfId,
        userUid: order.userUid,
        daySlot: order.daySlot,
        monthSlot: order.monthSlot,
        timeSlots: order.timeSlots,
        bookingId: paymentId,
        amount: rupees(order.amountPaise),
        customerPhone: order.raw.userDetails.phone,
        customerName: order.raw.userDetails.fullName,
        notifyCustomer: false, // players are notified by orderNotifications.confirmed
        ...(!isFull(order) && {
          splitInfo: `Split with: ${order.raw.shares.map((s) => `${s.name} (₹${rupees(s.amountPaise)})`).join(', ')}`,
        }),
      },
      log,
    ),
  );
}

/** Split: tells the organizer a teammate paid (push). Never throws, never awaited. */
function notifySharePaid(orderId, shareIndex, log) {
  runInBackground(
    ordersRepository
      .findById(orderId)
      .then((order) => orderNotifications.sharePaid(order, shareIndex, log))
      .catch((err) => log.warn({ err, orderId }, 'Could not send the share paid push')),
  );
}

/** Writes only: gives back the points of a confirmed order and un-redeems its coupon. */
async function revertSettlement(tx, ctx, order, now) {
  const s = order.raw.settlement;
  const { account } = ctx;
  const removable = Math.min(s.pointsCredited, account.balance + s.pointsRedeemed);
  if (s.pointsRedeemed || removable) {
    await loyaltyRepository.saveAccount(
      order.userUid,
      {
        balance: account.balance + s.pointsRedeemed - removable,
        holds: pruneHolds(account.holds, now),
      },
      { tx },
    );
  }
  if (s.pointsRedeemed) {
    await loyaltyRepository.addHistory(
      {
        userId: order.userUid,
        amount: s.pointsRedeemed,
        type: LOYALTY_TYPE.CREDIT,
        reason: 'Booking cancelled: points returned',
        transactionId: s.paymentId,
        context: { orderId: order.id },
      },
      { id: `orderReturnPoints_${order.id}`, tx },
    );
  }
  if (removable) {
    await loyaltyRepository.addHistory(
      {
        userId: order.userUid,
        amount: removable,
        type: LOYALTY_TYPE.DEBIT,
        reason: 'Booking cancelled: booking points removed',
        transactionId: s.paymentId,
        context: { orderId: order.id },
      },
      { id: `orderRemovePoints_${order.id}`, tx },
    );
  }
  if (s.couponCode && ctx.coupon) {
    await couponsRepository.unredeem(s.couponCode, order.raw.discountHoldRef, { tx });
  }
}

/**
 * Asks Razorpay for a refund of one captured share, unless Razorpay already has one for this
 * payment (an earlier run that stopped before saving it): that one is adopted instead, so a
 * payment is never refunded twice. The exact captured amount is refunded.
 */
async function refundOne(orderId, s, reason, log) {
  const amountPaise = s.authorizedAmountPaise ?? s.amountPaise;
  try {
    const failed = s.failedRefundIds ?? [];
    const existing = (await getGateway().listRefunds(s.razorpayPaymentId)).find(
      (r) => r?.id && r.status !== 'failed' && !failed.includes(r.id),
    );
    if (existing) {
      log.warn(
        { orderId, shareIndex: s.index, paymentId: s.razorpayPaymentId, refundId: existing.id },
        'Payment already has a refund at Razorpay: recorded instead of refunding again',
      );
      return {
        refunded: true,
        adopted: true,
        refundId: existing.id,
        status: existing.status,
        amountPaise: existing.amount ?? amountPaise,
      };
    }
  } catch (err) {
    // Razorpay itself refuses to refund more than was captured, so trying is still safe.
    log.warn({ err, orderId, paymentId: s.razorpayPaymentId }, 'Could not list refunds; refunding');
  }
  const r = await refundPayment(s.razorpayPaymentId, {
    reason: `order ${orderId}: ${reason}`,
    amountPaise,
    speed: 'optimum',
    notes: { kind: 'order', orderId, shareIndex: String(s.index) },
    log,
  });
  return { ...r, amountPaise };
}

/**
 * The share after Razorpay reported a refund's state (webhook, refund listing).
 * @param {object} s raw share
 * @param {{ id: string | null, status: string }} refund Razorpay refund (status pending |
 *   processed | failed)
 * @returns {object | null} null when nothing changes
 */
function withRefundOutcome(s, refund, at) {
  const failedIds = s.failedRefundIds ?? [];
  if (refund.id && failedIds.includes(refund.id)) return null; // an old, failed refund
  if (refund.status === 'processed') {
    if (s.refundStatus === REFUND_STATUS.PROCESSED && s.refundId === (refund.id ?? s.refundId)) {
      return null;
    }
    return {
      ...s,
      refundId: refund.id ?? s.refundId,
      refundStatus: REFUND_STATUS.PROCESSED,
      refundError: null,
      refundedAt: s.refundedAt ?? at,
      refundCheckedAt: at,
    };
  }
  if (refund.status === 'failed') {
    // Razorpay could not complete it (the money went back to us): forget the refund id so the
    // sweeper requests a new refund (a failed refund does not count against the payment).
    return {
      ...s,
      refundId: null,
      refundStatus: REFUND_STATUS.FAILED,
      refundError: 'Razorpay reported the refund as failed',
      failedRefundIds: refund.id ? [...failedIds, refund.id] : failedIds,
      refundCheckedAt: at,
    };
  }
  return { ...s, refundId: s.refundId ?? refund.id ?? null, refundCheckedAt: at };
}

/** Order status / sweeper flag once the shares' refunds changed. */
function refundProgress(order, shares) {
  const done = order.status === ORDER_STATUS.REFUND_INITIATED && refundsDone(shares);
  return {
    ...(done && { status: ORDER_STATUS.REFUNDED }),
    open: !done && shares.some(refundUnfinished),
  };
}

/** Logs refunds that need a person: retries are used up. */
function reportStuckRefunds(order, shares, log) {
  for (const s of shares.filter(refundNeedsAttention)) {
    log.error(
      {
        orderId: order.id,
        groupBookingId: order.splitGroupId ?? null,
        shareIndex: s.index,
        paymentId: s.razorpayPaymentId,
        amountPaise: s.refundAmountPaise ?? s.amountPaise,
        attempts: s.refundAttempts,
        refundError: s.refundError,
      },
      'REFUND NEEDS MANUAL ACTION: automatic retries used up (POST /api/orders/admin/refunds/:orderId/retry)',
    );
  }
}

/**
 * Refunds every captured share that has no refund yet (speed "optimum": instant when
 * possible). Each share is claimed in a transaction first (refundStatus "pending"), so two
 * runs at the same time never both call Razorpay for the same payment; a run that crashed
 * releases its claim after staleRefundClaimMs. Failed requests are retried by the sweeper.
 */
async function refundShares(
  orderId,
  { reason = 'order cancelled', log = logger, now = new Date() } = {},
) {
  const claimed = await runTransaction(async (tx) => {
    const order = await ordersRepository.findById(orderId, { tx });
    if (!order) return null;
    const todo = order.raw.shares.filter((s) => refundDue(s, now));
    if (!todo.length) return { order, todo };
    const at = now.toISOString();
    const shares = order.raw.shares.map((s) =>
      todo.some((t) => t.index === s.index)
        ? { ...s, refundStatus: REFUND_STATUS.PENDING, refundClaimedAt: at }
        : s,
    );
    await saveOrder(order, { shares, updatedAt: at }, { tx });
    return { order, todo };
  });
  if (!claimed?.todo.length) return { refunded: 0 };
  const { order, todo } = claimed;

  const results = new Map();
  for (const s of todo) {
    const r = await refundOne(orderId, s, reason, log);
    results.set(s.index, r);
    log[r.refunded ? 'info' : 'error'](
      {
        orderId,
        groupBookingId: order.splitGroupId ?? null,
        shareIndex: s.index,
        paymentId: s.razorpayPaymentId,
        refundId: r.refundId ?? null,
        amountPaise: r.amountPaise,
        refundStatus: r.refunded ? 'initiated' : 'failed',
        attempt: (s.refundAttempts ?? 0) + 1,
        ...(r.error && { error: r.error }),
      },
      r.refunded ? 'Refund initiated' : 'Refund request failed',
    );
  }

  const at = new Date().toISOString();
  const recorded = await runTransaction(async (tx) => {
    const fresh = await ordersRepository.findById(orderId, { tx });
    if (!fresh) return null;
    const shares = fresh.raw.shares.map((s) => {
      const r = results.get(s.index);
      if (!r) return s;
      if (s.refundId || s.refundStatus === REFUND_STATUS.PROCESSED) return s; // webhook was first
      const attempts = (s.refundAttempts ?? 0) + 1;
      if (!r.refunded) {
        return {
          ...s,
          refundAttempts: attempts,
          refundStatus: REFUND_STATUS.FAILED,
          refundError: String(r.error ?? 'failed').slice(0, 500),
        };
      }
      const initiated = {
        ...s,
        refundAttempts: attempts,
        refundId: r.refundId ?? null,
        // Razorpay said "already refunded" without telling us the refund: still "initiated",
        // reconcileRefunds finds it in the payment's refund list.
        refundStatus: REFUND_STATUS.INITIATED,
        refundError: null,
        refundAmountPaise: r.amountPaise,
        refundInitiatedAt: s.refundInitiatedAt ?? at,
        refundCheckedAt: at,
      };
      return r.adopted && r.status === 'processed'
        ? (withRefundOutcome(initiated, { id: r.refundId, status: 'processed' }, at) ?? initiated)
        : initiated;
    });
    await saveOrder(fresh, { shares, ...refundProgress(fresh, shares), updatedAt: at }, { tx });
    reportStuckRefunds(fresh, shares, log);
    return fresh;
  });

  // Tell each person whose refund was requested. Group bookings: one tracked WhatsApp +
  // email per member (never twice); other orders: the refund message.
  const after = recorded ? await ordersRepository.findById(orderId) : null;
  for (const s of todo) {
    const r = results.get(s.index);
    if (!r?.refunded) continue;
    // Members who paid a Payment Link (group bookings; Split 'n Pay teammates) get the tracked
    // WhatsApp + email refund notice; Checkout payers get the WhatsApp refund message.
    if (after && (isLinkGroup(after) || s.paymentLinkId)) {
      const share = after.raw.shares[s.index];
      runInBackground(orderNotifications.groupRefund(after, share, log));
    } else if (!r.adopted && !r.alreadyRefunded) {
      runInBackground(
        bookingNotifications.refunded(
          {
            phone: s.phone,
            userUid: s.uid ?? undefined,
            name: s.name,
            what: 'booking',
            reason,
            amount: rupees(s.amountPaise),
            paymentId: s.razorpayPaymentId,
          },
          log,
        ),
      );
    }
  }
  return { refunded: [...results.values()].filter((r) => r.refunded).length };
}

/**
 * Asks Razorpay about refunds that were initiated but not reported back (webhook late, lost
 * or not subscribed), at most every REFUND_STATUS_CHECK_MINUTES per refund (`force`: now).
 * processed -> PROCESSED; failed -> FAILED and requested again by refundShares.
 * @returns {Promise<{ checked: number, changed: number }>}
 */
async function reconcileRefunds(orderId, { log = logger, now = new Date(), force = false } = {}) {
  const order = await ordersRepository.findById(orderId);
  if (!order) return { checked: 0, changed: 0 };
  const everyMs = config.payments.refundStatusCheckMinutes * 60_000;
  const due = order.raw.shares.filter((s) => {
    if (s.status !== SHARE_STATUS.CAPTURED || !s.razorpayPaymentId) return false;
    if (s.refundStatus !== REFUND_STATUS.INITIATED) return false;
    const last = Date.parse(s.refundCheckedAt ?? s.refundInitiatedAt ?? '') || 0;
    return force || now.getTime() - last >= everyMs;
  });
  if (!due.length) return { checked: 0, changed: 0 };

  const found = new Map();
  for (const s of due) {
    try {
      const list = await getGateway().listRefunds(s.razorpayPaymentId);
      const refund = s.refundId
        ? list.find((r) => r?.id === s.refundId)
        : list.find((r) => r?.id && !(s.failedRefundIds ?? []).includes(r.id));
      found.set(
        s.index,
        refund ? { id: refund.id, status: refund.status } : { id: null, status: 'pending' },
      );
    } catch (err) {
      log.warn(
        { err, orderId, paymentId: s.razorpayPaymentId },
        'Could not check a refund with Razorpay',
      );
    }
  }
  if (!found.size) return { checked: due.length, changed: 0 };

  const at = now.toISOString();
  let changed = 0;
  await runTransaction(async (tx) => {
    const fresh = await ordersRepository.findById(orderId, { tx });
    if (!fresh) return;
    const shares = fresh.raw.shares.map((s) => {
      const refund = found.get(s.index);
      if (!refund || s.refundStatus !== REFUND_STATUS.INITIATED) return s;
      const next = withRefundOutcome(s, refund, at);
      if (next && next.refundStatus !== s.refundStatus) changed += 1;
      return next ?? s;
    });
    await saveOrder(fresh, { shares, ...refundProgress(fresh, shares), updatedAt: at }, { tx });
  });
  if (changed)
    log.info({ orderId, checked: due.length, changed }, 'Refund status reconciled with Razorpay');
  return { checked: due.length, changed };
}

/**
 * Group bookings: cancels the payment links of members who have not paid, so they stop
 * accepting payments. A link that turns out to be paid is reported as a payment (it is then
 * refunded as a late payment). Never throws.
 */
async function cancelOpenLinks(orderId, log) {
  const order = await ordersRepository.findById(orderId);
  if (!order || !hasPaymentLinks(order)) return;
  const open = order.raw.shares.filter(
    (s) =>
      s.paymentLinkId &&
      s.status !== SHARE_STATUS.CAPTURED &&
      !['cancelled', 'expired', 'paid'].includes(s.paymentLinkStatus),
  );
  const statuses = new Map();
  for (const s of open) {
    try {
      const { status } = await getGateway().cancelPaymentLink(s.paymentLinkId);
      statuses.set(s.index, status);
      log.info(
        {
          orderId,
          groupBookingId: order.splitGroupId,
          memberIndex: s.index,
          paymentLinkId: s.paymentLinkId,
          linkStatus: status,
        },
        'Group payment link cancelled',
      );
    } catch (err) {
      log.warn(
        { err, orderId, memberIndex: s.index, paymentLinkId: s.paymentLinkId },
        'Could not cancel a group payment link (it also expires at the deadline)',
      );
    }
  }
  if (!statuses.size) return;
  await runTransaction(async (tx) => {
    const fresh = await ordersRepository.findById(orderId, { tx });
    const shares = fresh.raw.shares.map((s) =>
      statuses.has(s.index) && s.status !== SHARE_STATUS.CAPTURED
        ? { ...s, paymentLinkStatus: statuses.get(s.index) }
        : s,
    );
    await saveOrder(fresh, { shares, updatedAt: new Date().toISOString() }, { tx });
  }).catch((err) => log.warn({ err, orderId }, 'Could not record the cancelled payment links'));
  if ([...statuses.values()].includes('paid')) {
    // Paid while being cancelled: pick the payment up now (it is refunded as late).
    await orderLifecycle
      .reconcileLinks(orderId, log)
      .catch((err) =>
        log.warn({ err, orderId }, 'Could not reconcile a paid link of a closed group'),
      );
  }
}

/**
 * Cancels (target "cancelled") or expires (target "expired") an order.
 * @param {string} orderId
 * @param {{ target: 'cancelled' | 'expired', reason: string, now?: Date, log?: object,
 *           results?: Map<number, object>, allowConfirmed?: boolean, ignoreClaim?: boolean }} options
 *   results: capture results to record first (a payment captured just before closing);
 *   allowConfirmed: also cancel a confirmed order (refund + revert points / coupon);
 *   ignoreClaim: the caller owns the running capture (slot taken during confirmation).
 * @returns {Promise<{ status: 'closed' | 'unchanged' | 'not_due' | 'capture_pending' | 'not_found',
 *   newStatus?: string }>}
 */
async function close(
  orderId,
  {
    target,
    reason,
    now = new Date(),
    log = logger,
    results = null,
    allowConfirmed = false,
    ignoreClaim = false,
  },
) {
  const outcome = await runTransaction(async (tx) => {
    const order = await ordersRepository.findById(orderId, { tx });
    if (!order) return { status: 'not_found' };
    if (CLOSED_STATUSES.includes(order.status)) return { status: 'unchanged' };
    const wasConfirmed = order.status === ORDER_STATUS.CONFIRMED;
    if (wasConfirmed && !allowConfirmed) return { status: 'unchanged' };
    if (target === ORDER_STATUS.EXPIRED) {
      if (order.holdExpiresAt.getTime() > now.getTime()) return { status: 'not_due' };
      if (captureStillPossible(order, now)) return { status: 'capture_pending' };
    }
    if (!ignoreClaim && captureClaimActive(order, now)) {
      throw new ConflictError('The payment is being completed. Please try again in a minute.');
    }

    // Reads first: the points account / coupon whose reservation or redemption is undone.
    const pricing = order.raw.pricing;
    const settlement = order.raw.settlement;
    const revert =
      wasConfirmed &&
      Boolean(settlement) &&
      !settlement.reverted &&
      Boolean(settlement.pointsRedeemed || settlement.pointsCredited || settlement.couponCode);
    const reserved = !wasConfirmed && ((pricing.pointsToRedeem ?? 0) > 0 || pricing.couponCode);
    const ctx =
      revert || reserved
        ? await discounts.load({
            userUid: order.userUid,
            couponCode: (revert ? settlement.couponCode : pricing.couponCode) ?? null,
            tx,
            withRedemptions: false,
          })
        : null;

    // Free the slots: drop the holds, or cancel the confirmed bookings (kept for history).
    const own = isOwnHold(orderId);
    await bookingsRepository.replace(
      order.turfId,
      (stored) =>
        wasConfirmed
          ? stored.map((raw) =>
              raw?.orderId === orderId && raw.status === BOOKING_STATUS.CONFIRMED
                ? {
                    ...raw,
                    status: BOOKING_STATUS.CANCELLED,
                    cancelledAt: Timestamp.now(),
                    refundAmount: raw.price ?? 0,
                    refundStatus: 'Full refund (cancelled before the day of play)',
                  }
                : raw,
            )
          : stored.filter((raw) => !own(raw)),
      { tx },
    );

    const shareTarget =
      target === ORDER_STATUS.EXPIRED ? SHARE_STATUS.EXPIRED : SHARE_STATUS.CANCELLED;
    const shares = applyCaptureResults(order.raw.shares, results, now).map((s) => {
      if (![SHARE_STATUS.PENDING, SHARE_STATUS.FAILED, SHARE_STATUS.AUTHORIZED].includes(s.status))
        return s;
      // Authorized but never captured: released (captured and refunded) after the close.
      const uncapturedPaymentIds =
        s.status === SHARE_STATUS.AUTHORIZED
          ? addId(s.uncapturedPaymentIds, s.razorpayPaymentId)
          : s.uncapturedPaymentIds;
      return { ...s, status: shareTarget, uncapturedPaymentIds };
    });
    const refund = shares.some(needsRefund);
    const release = releasePending(order, shares);

    if (ctx && revert) await revertSettlement(tx, ctx, order, now);
    else if (ctx) await discounts.release(tx, ctx, { ref: order.raw.discountHoldRef, now });

    const at = now.toISOString();
    const newStatus = refund ? ORDER_STATUS.REFUND_INITIATED : target;
    await saveOrder(
      order,
      {
        status: newStatus,
        open: refund || release,
        shares,
        razorpayPaymentIds: shares.reduce(
          (ids, s) => addId(ids, s.razorpayPaymentId),
          order.raw.razorpayPaymentIds,
        ),
        ...(results && {
          captureState: allCaptured(shares) ? CAPTURE_STATE.DONE : CAPTURE_STATE.PARTIAL,
        }),
        ...(target === ORDER_STATUS.EXPIRED ? { expiredAt: at } : { cancelledAt: at }),
        cancelReason: reason,
        ...(revert && { settlement: { ...settlement, reverted: true } }),
        updatedAt: at,
      },
      { tx },
    );
    log.info({ orderId, from: order.status, to: newStatus, reason }, 'Order closed');
    log.info(
      {
        orderId,
        groupBookingId: order.splitGroupId ?? null,
        turfId: order.turfId,
        monthSlot: order.monthSlot,
        timeSlots: order.timeSlots,
        slotStatus: wasConfirmed ? 'booking cancelled' : 'available',
      },
      'Slot released',
    );
    return {
      status: 'closed',
      newStatus,
      refund,
      release,
      linkGroup: isLinkGroup(order),
      links: hasPaymentLinks(order),
    };
  });

  if (outcome.status === 'closed') {
    // Payment Links (group bookings, Split 'n Pay teammates): stop the unpaid ones first, so
    // nobody pays into a closed booking.
    if (outcome.links) await cancelOpenLinks(orderId, log);
    // Authorized shares: captured and refunded now (refundShares below sends those refunds
    // too). A failure never blocks the close: the sweeper retries it.
    if (outcome.release) {
      await releaseAuthorized(orderId, { log, reason }).catch((err) =>
        log.warn({ err, orderId }, 'Could not release authorized payments (the sweeper retries)'),
      );
    }
    // The slots are already free: refunds never hold them up (failures are retried later).
    if (outcome.refund) await refundShares(orderId, { reason, log });
    if (outcome.linkGroup) {
      const closedOrder = await ordersRepository.findById(orderId).catch(() => null);
      if (closedOrder) {
        groupBookingLog.cancelled(closedOrder, (sh) => memberRefundStatus(closedOrder, sh), log);
      }
    }
    runInBackground(
      ordersRepository
        .findById(orderId)
        .then((closed) =>
          orderNotifications.closed(
            closed,
            {
              expired: target === ORDER_STATUS.EXPIRED,
              byPlayer: reason.startsWith('cancelled by player'),
            },
            log,
          ),
        )
        .catch((err) =>
          log.warn({ err, orderId }, 'Could not send the order closed notifications'),
        ),
    );
  }
  return outcome;
}

/** SPLIT: captures one authorized share, retrying transient errors. */
async function captureWithRetry(share, orderId, log) {
  let attempts = 0;
  let error = null;
  for (const delay of lifecycleSettings.captureRetryDelaysMs) {
    if (delay) await sleep(delay);
    attempts += 1;
    try {
      await getGateway().capturePayment(
        share.razorpayPaymentId,
        share.authorizedAmountPaise ?? share.amountPaise,
      );
      return { captured: true, attempts };
    } catch (err) {
      error = err?.message ?? String(err);
      log.warn({ err, orderId, shareIndex: share.index, attempts }, 'Split share capture failed');
    }
  }
  return { captured: false, attempts, error };
}

/**
 * SPLIT: records capture results and confirms the order once every share is captured.
 * With no results (a payment.captured webhook) it only confirms; it never writes a partial
 * state, so it cannot disturb a capture run in progress.
 */
async function settleSplit(orderId, results, log = logger, now = new Date()) {
  let outcome;
  try {
    outcome = await runTransaction(async (tx) => {
      const order = await ordersRepository.findById(orderId, { tx });
      if (!order) return { status: 'not_found' };
      if (order.status === ORDER_STATUS.CONFIRMED) return { status: 'already_processed' };
      const shares = applyCaptureResults(order.raw.shares, results, now);
      const at = now.toISOString();

      if (order.status !== ORDER_STATUS.PENDING_SPLIT) {
        // Closed while capturing (cannot normally happen: cancel waits for the capture claim).
        if (!results.size) return { status: 'closed' };
        const refund = shares.some(needsRefund);
        await saveOrder(
          order,
          {
            shares,
            captureState: allCaptured(shares) ? CAPTURE_STATE.DONE : CAPTURE_STATE.PARTIAL,
            ...(refund && { status: ORDER_STATUS.REFUND_INITIATED, open: true }),
            updatedAt: at,
          },
          { tx },
        );
        return { status: 'closed', refund };
      }
      if (!allCaptured(shares)) {
        if (!results.size) return { status: 'waiting' };
        await saveOrder(
          order,
          { shares, captureState: CAPTURE_STATE.PARTIAL, updatedAt: at },
          { tx },
        );
        return {
          status: 'partial',
          failed: shares.filter((s) => s.status !== SHARE_STATUS.CAPTURED).map((s) => s.index),
        };
      }
      // All or nothing within the deadline: a link payment after it never completes the
      // booking (the order is expired and everyone refunded instead).
      if (!linkPaymentsOnTime(order, shares)) return { status: 'late' };
      const paymentId = shares[0].razorpayPaymentId;
      const bookings = await confirmInTx(tx, order, {
        shares,
        paymentId,
        now,
        log,
        captureState: CAPTURE_STATE.DONE,
      });
      return { status: 'confirmed', order, paymentId, bookings };
    });
  } catch (err) {
    if (!(err instanceof SlotTakenSignal)) throw err;
    log.warn({ orderId }, 'Split order paid but a slot was taken: refunding');
    await close(orderId, {
      target: ORDER_STATUS.CANCELLED,
      reason: 'slot no longer available',
      results,
      ignoreClaim: true,
      now,
      log,
    });
    return { status: 'refunded' };
  }

  if (outcome.status === 'confirmed') {
    afterConfirmed(outcome.order, outcome.paymentId, log);
    log.info({ orderId }, 'Split order confirmed: every share captured');
    if (isLinkGroup(outcome.order)) {
      const confirmed = await ordersRepository.findById(orderId).catch(() => null);
      if (confirmed) groupBookingLog.confirmed(confirmed, log);
    }
    return { status: 'confirmed', bookings: outcome.bookings };
  }
  if (outcome.status === 'late') {
    await close(orderId, {
      target: ORDER_STATUS.EXPIRED,
      reason: 'payment not completed in time',
      now,
      log,
    });
    return { status: 'expired' };
  }
  if (outcome.status === 'partial') {
    log.error(
      { orderId, failedShares: outcome.failed },
      'SPLIT CAPTURE INCOMPLETE: retrying until the manual capture window ends; check Razorpay',
    );
  }
  if (outcome.refund) await refundShares(orderId, { reason: 'order closed', log });
  return outcome;
}

/**
 * SPLIT: every share is authorized: claim the capture (one run at a time), extend the slot
 * holds to captureExpiresAt, capture each authorized payment, then settle. Also the
 * sweeper's retry for partial / crashed runs.
 */
async function captureSplit(orderId, log = logger, now = new Date()) {
  const claim = await runTransaction(async (tx) => {
    const order = await ordersRepository.findById(orderId, { tx });
    if (!order || !captureRetryDue(order, now)) return null;
    // Everyone has paid: the slots stay held while the shares are captured (retries run
    // until captureExpiresAt, past the payment deadline), so nobody else can book them.
    const until = order.captureExpiresAt.toISOString();
    const own = isOwnHold(orderId);
    await bookingsRepository.replace(
      order.turfId,
      (stored) =>
        stored.map((raw) =>
          own(raw) && raw.holdExpiresAt !== until ? { ...raw, holdExpiresAt: until } : raw,
        ),
      { tx },
    );
    await saveOrder(
      order,
      {
        captureState: CAPTURE_STATE.IN_PROGRESS,
        captureStartedAt: now.toISOString(),
        updatedAt: now.toISOString(),
      },
      { tx },
    );
    return order;
  });
  if (!claim) return { status: 'skipped' };

  const results = new Map();
  for (const share of claim.raw.shares) {
    if (share.status !== SHARE_STATUS.AUTHORIZED) continue;
    results.set(share.index, await captureWithRetry(share, orderId, log));
  }
  return settleSplit(orderId, results, log, now);
}

/** Refunds one payment that is not the order's (a second payment, or captured by hand). */
async function refundStray(orderId, shareIndex, paymentId, reason, log) {
  log.warn({ orderId, shareIndex, paymentId, reason }, 'Refunding a payment the order cannot use');
  return refundPayment(paymentId, {
    reason: `order ${orderId}: ${reason}`,
    speed: 'optimum',
    notes: { kind: 'order', orderId, shareIndex: String(shareIndex), stray: 'true' },
    log,
  });
}

/** SPLIT through Checkout (manual capture): authorized payments it does not use are released. */
const releasable = (order) =>
  (order.paymentMode ?? order.raw?.paymentMode) === PAYMENT_MODE.SPLIT && !isLinkGroup(order);

/** Payment ids of a share that still have to be released (captured and refunded). */
function unreleased(s) {
  const done = s.releasedPaymentIds ?? [];
  return (s.uncapturedPaymentIds ?? []).filter((id) => !done.includes(id));
}

/** A release that still needs work (retries not used up). */
function releasePending(order, shares) {
  return (
    releasable(order) &&
    shares.some((s) =>
      unreleased(s).some(
        (id) => (s.releaseAttempts?.[id] ?? 0) < lifecycleSettings.maxRefundAttempts,
      ),
    )
  );
}

/**
 * Never tried, or the last try (`releaseClaimedAt`: when it started) is old enough: past the
 * time a running try may take (staleRefundClaimMs) and past the retry backoff.
 */
function releaseDue(s, paymentId, now) {
  const attempts = s.releaseAttempts?.[paymentId] ?? 0;
  if (attempts >= lifecycleSettings.maxRefundAttempts) return false;
  const last = Date.parse(s.releaseClaimedAt?.[paymentId] ?? '');
  if (Number.isNaN(last)) return true;
  const backoff = lifecycleSettings.refundRetryBackoffMs;
  const wait = Math.max(
    lifecycleSettings.staleRefundClaimMs,
    backoff[Math.min(attempts, backoff.length - 1)] ?? 0,
  );
  return now.getTime() - last >= wait;
}

/**
 * Releases one payment: asks Razorpay where it stands, captures it if it is still only
 * authorized, then refunds it. The share's own payment (authorized when the order closed)
 * is refunded by refundShares like any captured share (tracked, retried, the payer told);
 * any other payment (late, duplicate, wrong amount) is refunded here.
 * @returns {Promise<{ ok: boolean, own?: boolean, amountPaise?: number, error?: string }>}
 */
async function releaseOne(order, share, paymentId, reason, log) {
  let payment;
  try {
    payment = await getGateway().fetchPayment(paymentId);
  } catch (err) {
    return { ok: false, error: `could not fetch the payment: ${err?.message ?? err}` };
  }
  const amountPaise = payment.amountPaise ?? share.authorizedAmountPaise ?? share.amountPaise;
  // Already given back by Razorpay (its own auto-refund), or never taken.
  if (payment.status === 'refunded' || payment.status === 'failed') return { ok: true };
  if (payment.status === 'captured' && payment.amountRefundedPaise >= amountPaise) {
    return { ok: true };
  }
  if (payment.status === 'authorized') {
    const capture = await captureWithRetry(
      { index: share.index, razorpayPaymentId: paymentId, authorizedAmountPaise: amountPaise },
      order.id,
      log,
    );
    if (!capture.captured) return { ok: false, error: capture.error ?? 'capture failed' };
  } else if (payment.status !== 'captured') {
    return { ok: false, error: `payment is ${payment.status}` };
  }
  const own = paymentId === share.razorpayPaymentId && share.status !== SHARE_STATUS.CAPTURED;
  if (own) return { ok: true, own: true, amountPaise };
  const refund = await refundStray(order.id, share.index, paymentId, reason, log);
  return refund.refunded ? { ok: true } : { ok: false, error: refund.error ?? 'refund failed' };
}

/**
 * SPLIT: captures and refunds every authorized payment the order will not use (cancelled or
 * expired with authorized shares; late, duplicate or wrong-amount payments). Each try is
 * claimed in a transaction first (`releaseClaimedAt`), so concurrent runs (close, webhook,
 * sweeper) never work on the same payment at once; a failed one is retried by the sweeper
 * with the refund backoff, up to maxRefundAttempts (then: REFUND NEEDS MANUAL ACTION in the
 * log, and Razorpay's own auto-refund remains the fallback). Capturing or refunding twice is
 * harmless anyway: Razorpay answers "already captured" / refuses to refund more than paid.
 * @returns {Promise<{ released: number, failed: number }>}
 */
async function releaseAuthorized(orderId, { log = logger, now = new Date(), reason = null } = {}) {
  const claimed = await runTransaction(async (tx) => {
    const order = await ordersRepository.findById(orderId, { tx });
    if (!order || !releasable(order)) return null;
    const todo = order.raw.shares.flatMap((s) =>
      unreleased(s)
        .filter((id) => releaseDue(s, id, now))
        .map((paymentId) => ({ index: s.index, paymentId })),
    );
    if (!todo.length) return null;
    const at = now.toISOString();
    const shares = order.raw.shares.map((s) => {
      const mine = todo.filter((t) => t.index === s.index);
      if (!mine.length) return s;
      const claims = Object.fromEntries(mine.map((t) => [t.paymentId, at]));
      return { ...s, releaseClaimedAt: { ...(s.releaseClaimedAt ?? {}), ...claims } };
    });
    await saveOrder(order, { shares, open: true, updatedAt: at }, { tx });
    return { order, todo };
  });
  if (!claimed) return { released: 0, failed: 0 };

  const why = reason ?? claimed.order.cancelReason ?? 'payment not used by the booking';
  const results = [];
  for (const { index, paymentId } of claimed.todo) {
    const share = claimed.order.raw.shares[index];
    const r = await releaseOne(claimed.order, share, paymentId, why, log);
    results.push({ index, paymentId, ...r });
    log[r.ok ? 'info' : 'warn'](
      {
        orderId,
        shareIndex: index,
        paymentId,
        ...(r.own && { refund: 'tracked on the share' }),
        ...(r.error && { error: r.error }),
      },
      r.ok ? 'Unused authorized payment released' : 'Releasing an authorized payment failed',
    );
  }

  const at = new Date().toISOString();
  const recorded = await runTransaction(async (tx) => {
    const fresh = await ordersRepository.findById(orderId, { tx });
    if (!fresh) return null;
    const shares = fresh.raw.shares.map((s) => {
      const mine = results.filter((r) => r.index === s.index);
      if (!mine.length) return s;
      // releaseClaimedAt stays: the start of the last try, which the retry backoff counts from.
      let next = { ...s };
      for (const r of mine) {
        if (!r.ok) {
          next.releaseAttempts = {
            ...(next.releaseAttempts ?? {}),
            [r.paymentId]: (next.releaseAttempts?.[r.paymentId] ?? 0) + 1,
          };
          next.releaseError = String(r.error).slice(0, 500);
          continue;
        }
        next.releasedPaymentIds = addId(next.releasedPaymentIds ?? [], r.paymentId);
        next.releaseError = null;
        if (r.own && next.razorpayPaymentId === r.paymentId) {
          // Captured by us: from here on it is a captured share that refundShares refunds.
          next = {
            ...next,
            status: SHARE_STATUS.CAPTURED,
            authorizedAmountPaise: next.authorizedAmountPaise ?? r.amountPaise,
            capturedAt: next.capturedAt ?? at,
            captureError: null,
          };
        }
      }
      return next;
    });
    const refund = CLOSED_STATUSES.includes(fresh.status) && shares.some(needsRefund);
    const status =
      refund && fresh.status !== ORDER_STATUS.REFUND_INITIATED
        ? ORDER_STATUS.REFUND_INITIATED
        : fresh.status;
    const open =
      PAYABLE_STATUSES.includes(fresh.status) ||
      releasePending(fresh, shares) ||
      (status === ORDER_STATUS.REFUND_INITIATED && shares.some(refundUnfinished));
    await saveOrder(fresh, { shares, status, open, updatedAt: at }, { tx });
    for (const s of shares) {
      for (const id of unreleased(s)) {
        if ((s.releaseAttempts?.[id] ?? 0) >= lifecycleSettings.maxRefundAttempts) {
          log.error(
            { orderId, shareIndex: s.index, paymentId: id, error: s.releaseError },
            'REFUND NEEDS MANUAL ACTION: could not capture and refund an authorized payment (Razorpay auto-refunds it within 5 days)',
          );
        }
      }
    }
    return { refund };
  });
  if (recorded?.refund) await refundShares(orderId, { reason: why, log });
  const failed = results.filter((r) => !r.ok).length;
  return { released: results.length - failed, failed };
}

/**
 * @typedef {{ orderId: string, shareIndex: number, paymentId: string, amountPaise?: number | null }} PaymentRef
 */

export const orderLifecycle = {
  captureSplit,
  settleSplit,
  close,
  refundShares,
  releaseAuthorized,

  /**
   * @param {PaymentRef & { paidAt?: Date | null }} p paidAt: when the member paid (Razorpay's
   *   payment time). SPLIT: a payment made before holdExpiresAt counts even when its webhook
   *   is processed after it; without paidAt the server's clock decides.
   */
  async paymentAuthorized(
    { orderId, shareIndex, paymentId, amountPaise = null, paidAt = null },
    log = logger,
  ) {
    const now = new Date();
    const outcome = await runTransaction(async (tx) => {
      const order = await ordersRepository.findById(orderId, { tx });
      const share = order?.raw.shares[shareIndex];
      if (!share) return { status: 'not_found' };
      // Payment Links capture automatically: the payment.captured that follows is what counts.
      if (share.paymentLinkId) return { status: 'ignored' };
      if (share.razorpayPaymentId === paymentId && PAID.includes(share.status)) {
        return {
          status: 'already_processed',
          allAuthorized: !isFull(order) && allSharesPaid(order.raw.shares),
        };
      }
      const at = now.toISOString();
      const shares = order.raw.shares.slice();
      const paymentIds = addId(order.raw.razorpayPaymentIds, paymentId);
      const closed = !PAYABLE_STATUSES.includes(order.status);
      const madeAt = paidAt && paidAt.getTime() < now.getTime() ? paidAt : now;
      const late = closed || (!isFull(order) && madeAt.getTime() > order.holdExpiresAt.getTime());
      const mismatch = amountPaise !== null && amountPaise !== share.amountPaise;

      if (late || mismatch || PAID.includes(share.status)) {
        // Not used by the order: SPLIT releases it (captured and refunded right after this);
        // FULL is auto-captured by Razorpay and then refunded by paymentCaptured.
        shares[shareIndex] = {
          ...share,
          uncapturedPaymentIds: addId(share.uncapturedPaymentIds, paymentId),
        };
        await saveOrder(order, { shares, razorpayPaymentIds: paymentIds, updatedAt: at }, { tx });
        const status = late ? 'late_left_uncaptured' : mismatch ? 'amount_mismatch' : 'duplicate';
        return { status, closed };
      }

      shares[shareIndex] = {
        ...share,
        status: SHARE_STATUS.AUTHORIZED,
        razorpayPaymentId: paymentId,
        authorizedAmountPaise: amountPaise ?? share.amountPaise,
        authorizedAt: at,
        failureReason: null,
        captureError: null,
      };
      await saveOrder(order, { shares, razorpayPaymentIds: paymentIds, updatedAt: at }, { tx });
      return {
        status: 'authorized',
        allAuthorized: !isFull(order) && allSharesPaid(shares),
        waitingFor: shares.filter((s) => !PAID.includes(s.status)).length,
      };
    });

    if (outcome.status === 'amount_mismatch') {
      log.error({ orderId, shareIndex, paymentId, amountPaise }, 'Authorized amount mismatch');
    }
    // Paid into an order that is already over (cancelled, expired): the payer is told it is
    // refunded. Once per share.
    if (outcome.status === 'late_left_uncaptured' && outcome.closed) {
      runInBackground(
        ordersRepository
          .findById(orderId)
          .then((o) => orderNotifications.latePayment(o, shareIndex, log))
          .catch((err) => log.warn({ err, orderId }, 'Could not send the late payment notice')),
      );
    }
    // SPLIT: give the unused payment back now (not awaited: the webhook answers at once; the
    // sweeper retries a release that fails).
    if (['late_left_uncaptured', 'amount_mismatch', 'duplicate'].includes(outcome.status)) {
      runInBackground(
        releaseAuthorized(orderId, { log }).catch((err) =>
          log.warn({ err, orderId }, 'Could not release an unused payment (the sweeper retries)'),
        ),
      );
    }
    if (outcome.allAuthorized) {
      const capture = await captureSplit(orderId, log);
      return { ...outcome, capture: capture.status };
    }
    if (outcome.status === 'authorized') notifySharePaid(orderId, shareIndex, log);
    return outcome;
  },

  /**
   * @param {PaymentRef & { paidAt?: Date | null, razorpayOrderId?: string | null }} p
   *   paidAt: when Razorpay took the payment (group bookings: decides whether it was in time);
   *   razorpayOrderId: the Razorpay order a payment link created for the payment.
   */
  async paymentCaptured(
    { orderId, shareIndex, paymentId, amountPaise = null, paidAt = null, razorpayOrderId = null },
    log = logger,
  ) {
    const now = new Date();
    const single = new Map([
      [
        shareIndex,
        { captured: true, attempts: 0, paymentId, amountPaise, paidAt, razorpayOrderId },
      ],
    ]);
    let outcome;
    try {
      outcome = await runTransaction(async (tx) => {
        const order = await ordersRepository.findById(orderId, { tx });
        const share = order?.raw.shares[shareIndex];
        if (!share) return { status: 'not_found' };
        const samePayment = share.razorpayPaymentId === paymentId;
        if (samePayment && share.status === SHARE_STATUS.CAPTURED) {
          return {
            status: 'already_processed',
            settle: !isFull(order) && order.status === ORDER_STATUS.PENDING_SPLIT,
          };
        }
        // SPLIT: a payment the order does not use, captured by releaseAuthorized (or by hand):
        // releaseAuthorized refunds it (and the sweeper retries it), nothing to do here.
        if (releasable(order) && (share.uncapturedPaymentIds ?? []).includes(paymentId)) {
          return { status: 'releasing' };
        }
        // A different payment for a share that already has one: refund it.
        if (share.razorpayPaymentId && !samePayment && PAID.includes(share.status)) {
          return { status: 'duplicate_payment' };
        }
        if (order.status === ORDER_STATUS.CONFIRMED) return { status: 'duplicate_payment' };
        // Payment Links take only the exact amount (accept_partial off); anything else is not
        // this member's share and is refunded on its own.
        const link = Boolean(share.paymentLinkId);
        if (link && amountPaise !== null && amountPaise !== share.amountPaise) {
          return { status: 'amount_mismatch' };
        }

        const at = now.toISOString();
        // Paid after the deadline? Payment Links and auto-captured Checkout shares (the
        // organizer's) are judged here, by Razorpay's payment time. A share already authorized
        // with this payment was judged on time when it was authorized (its capture may
        // legitimately come later, from captureSplit).
        const judged = samePayment && share.status === SHARE_STATUS.AUTHORIZED;
        const late = !isFull(order) && !judged && !onTime(order, paidAt ?? now);
        const shares = applyCaptureResults(order.raw.shares, single, now).map((s) =>
          late && s.index === shareIndex ? { ...s, paidLate: true } : s,
        );
        const paymentIds = addId(order.raw.razorpayPaymentIds, paymentId);
        const orderIds = addId(order.raw.razorpayOrderIds, razorpayOrderId);
        if (CLOSED_STATUSES.includes(order.status)) {
          // Paid after the order was cancelled / expired: refund.
          await saveOrder(
            order,
            {
              shares,
              razorpayOrderIds: orderIds,
              razorpayPaymentIds: paymentIds,
              status: ORDER_STATUS.REFUND_INITIATED,
              open: true,
              updatedAt: at,
            },
            { tx },
          );
          return { status: 'late_payment', link };
        }
        if (isFull(order)) {
          const bookings = await confirmInTx(tx, order, { shares, paymentId, now, log });
          return { status: 'confirmed', order, bookings };
        }
        await saveOrder(
          order,
          { shares, razorpayOrderIds: orderIds, razorpayPaymentIds: paymentIds, updatedAt: at },
          { tx },
        );
        // Paid after the deadline, before the sweeper closed it: the order expires now (this
        // payment included in the refunds); `paidLate` keeps it from ever being confirmed.
        if (late) return { status: 'late_expire' };
        return {
          status: 'captured',
          settle: allCaptured(shares),
          // Split 'n Pay: a teammate's link was the last payment while the organizer's share is
          // only authorized: capture it now (then the booking is confirmed).
          capture: !allCaptured(shares) && allSharesPaid(shares),
          link,
        };
      });
    } catch (err) {
      if (!(err instanceof SlotTakenSignal)) throw err;
      log.warn({ orderId, paymentId }, 'Order paid but a slot was taken: refunding');
      await close(orderId, {
        target: ORDER_STATUS.CANCELLED,
        reason: 'slot no longer available',
        results: single,
        ignoreClaim: true,
        now,
        log,
      });
      return { status: 'refunded' };
    }

    switch (outcome.status) {
      case 'confirmed':
        afterConfirmed(outcome.order, paymentId, log);
        return { status: 'confirmed', bookings: outcome.bookings };
      case 'late_payment':
        if (outcome.link) {
          log.warn(
            { orderId, memberIndex: shareIndex, paymentId },
            'Late group payment: the group booking is closed, refunding (never reactivated)',
          );
        }
        await refundShares(orderId, { reason: 'paid after the order was closed', log });
        // Group bookings: the member gets the group refund message (refundShares).
        if (!outcome.link) {
          runInBackground(
            ordersRepository
              .findById(orderId)
              .then((closed) => orderNotifications.latePayment(closed, shareIndex, log))
              .catch((err) => log.warn({ err, orderId }, 'Could not send the late payment notice')),
          );
        }
        return { status: 'refunded' };
      case 'late_expire':
        log.warn(
          { orderId, memberIndex: shareIndex, paymentId },
          'Split payment arrived after the deadline: expiring the order and refunding',
        );
        await close(orderId, {
          target: ORDER_STATUS.EXPIRED,
          reason: 'payment not completed in time',
          // The deadline is judged by Razorpay's payment time; the server clock may lag it.
          now: paidAt && paidAt > now ? paidAt : now,
          log,
        });
        return { status: 'refunded' };
      case 'duplicate_payment':
        await refundStray(orderId, shareIndex, paymentId, 'duplicate payment', log);
        return { status: 'refunded' };
      case 'amount_mismatch':
        log.error(
          { orderId, memberIndex: shareIndex, paymentId, amountPaise },
          'Group payment amount does not match the member share: refunding it',
        );
        await refundStray(orderId, shareIndex, paymentId, 'amount does not match the share', log);
        return { status: 'refunded' };
      default:
        if (outcome.status === 'captured' && !outcome.settle && !outcome.capture) {
          notifySharePaid(orderId, shareIndex, log);
        }
        if (outcome.link && outcome.status === 'captured') {
          log.info(
            { orderId, memberIndex: shareIndex, paymentId },
            'Group member payment successful (verified with Razorpay)',
          );
          const progress = await ordersRepository.findById(orderId).catch(() => null);
          if (progress) groupBookingLog.progress(progress, log);
        }
        if (outcome.settle) {
          const settled = await settleSplit(orderId, new Map(), log, now);
          return { status: outcome.status, settled: settled.status };
        }
        if (outcome.capture) {
          const capture = await captureSplit(orderId, log);
          return { status: outcome.status, capture: capture.status };
        }
        return { status: outcome.status };
    }
  },

  /**
   * FULL, unpaid: asks Razorpay whether the order was paid after all (the app was closed
   * during the UPI redirect AND the webhook was lost or is late). A captured payment
   * confirms the order exactly like the webhook would; idempotent.
   * @returns {Promise<{ status: 'confirmed' | 'refunded' | 'processing' | 'unpaid' | 'unknown'
   *   | 'skipped', paymentId?: string }>}
   *   processing: a payment is authorized and Razorpay is about to capture it.
   *   unknown: Razorpay could not be reached.
   */
  async reconcile(orderId, log = logger) {
    const order = await ordersRepository.findById(orderId);
    if (!order || !isFull(order) || !PAYABLE_STATUSES.includes(order.status)) {
      return { status: 'skipped' };
    }
    const share = order.raw.shares[0];
    let payments;
    try {
      payments = await getGateway().listOrderPayments(share.razorpayOrderId);
    } catch (err) {
      log.warn({ err, orderId }, 'Could not fetch the Razorpay payments of an order');
      return { status: 'unknown' };
    }
    const fullAmount = (p) =>
      !Number.isFinite(p.amountPaise) || p.amountPaise === share.amountPaise;
    const captured = payments.find((p) => p?.status === 'captured' && fullAmount(p));
    if (payments.some((p) => p?.status === 'captured' && !fullAmount(p))) {
      log.error({ orderId, payments: payments.map((p) => p.id) }, 'Captured amount mismatch');
    }
    if (captured) {
      const result = await orderLifecycle.paymentCaptured(
        {
          orderId,
          shareIndex: share.index,
          paymentId: captured.id,
          amountPaise: captured.amountPaise,
        },
        log,
      );
      log.info({ orderId, paymentId: captured.id, ...result }, 'Order reconciled with Razorpay');
      const status = result.status === 'already_processed' ? 'confirmed' : result.status;
      return { status, paymentId: captured.id };
    }
    if (payments.some((p) => p?.status === 'authorized')) return { status: 'processing' };
    return { status: 'unpaid' };
  },

  /**
   * SPLIT paid through Checkout, unpaid shares: asks Razorpay whether each was paid (the
   * webhook is late or lost) and applies it exactly like the webhook: authorized -> the share
   * is authorized (the last one captures all), captured -> captured. Idempotent.
   * @returns {Promise<{ status: 'checked' | 'skipped', found: number, unknown: number }>}
   */
  async reconcileShares(orderId, log = logger) {
    const order = await ordersRepository.findById(orderId);
    if (!order || isFull(order) || isLinkGroup(order) || !PAYABLE_STATUSES.includes(order.status)) {
      return { status: 'skipped', found: 0, unknown: 0 };
    }
    let found = 0;
    let unknown = 0;
    for (const share of order.raw.shares) {
      if (PAID.includes(share.status) || !share.razorpayOrderId) continue;
      let payments;
      try {
        payments = await getGateway().listOrderPayments(share.razorpayOrderId);
      } catch (err) {
        unknown += 1;
        log.warn({ err, orderId, shareIndex: share.index }, 'Could not fetch a share payment');
        continue;
      }
      const exact = (p) => !Number.isFinite(p.amountPaise) || p.amountPaise === share.amountPaise;
      const paid =
        payments.find((p) => p?.status === 'captured' && exact(p)) ??
        payments.find((p) => p?.status === 'authorized' && exact(p));
      if (!paid) continue;
      const ref = {
        orderId,
        shareIndex: share.index,
        paymentId: paid.id,
        amountPaise: paid.amountPaise ?? share.amountPaise,
      };
      const result =
        paid.status === 'captured'
          ? await orderLifecycle.paymentCaptured({ ...ref, paidAt: paid.createdAt ?? null }, log)
          : await orderLifecycle.paymentAuthorized({ ...ref, paidAt: paid.createdAt }, log);
      found += 1;
      log.info(
        { orderId, shareIndex: share.index, paymentId: paid.id, result: result.status },
        'Split share payment found with Razorpay (reconciled)',
      );
    }
    return { status: 'checked', found, unknown };
  },

  /** @param {PaymentRef & { reason?: string }} p */
  async paymentFailed({ orderId, shareIndex, paymentId, reason }, log = logger) {
    const now = new Date();
    return runTransaction(async (tx) => {
      const order = await ordersRepository.findById(orderId, { tx });
      const share = order?.raw.shares[shareIndex];
      if (!share) return { status: 'not_found' };
      if (share.failedPaymentIds.includes(paymentId)) return { status: 'already_processed' };
      // Another attempt already succeeded, or the order is over: nothing to change.
      if (PAID.includes(share.status) || !PAYABLE_STATUSES.includes(order.status)) {
        return { status: 'ignored' };
      }
      const at = now.toISOString();
      const failureReason = String(reason || 'Payment failed').slice(0, 300);
      const shares = order.raw.shares.slice();
      shares[shareIndex] = {
        ...share,
        status: SHARE_STATUS.FAILED,
        failureReason,
        failedAt: at,
        failedPaymentIds: addId(share.failedPaymentIds, paymentId),
      };
      await saveOrder(
        order,
        {
          shares,
          razorpayPaymentIds: addId(order.raw.razorpayPaymentIds, paymentId),
          failureReason,
          ...(isFull(order) && { status: ORDER_STATUS.FAILED }),
          updatedAt: at,
        },
        { tx },
      );
      log.info({ orderId, shareIndex, paymentId, failureReason }, 'Order payment failed');
      return { status: 'failed' };
    });
  },

  /**
   * refund.processed / refund.failed for a refund of one of the order's payments.
   * processed: PROCESSED (the only way besides reconcileRefunds). failed: FAILED, and the
   * sweeper requests a new refund (until maxRefundAttempts, then an admin is needed).
   * @param {'refund.processed' | 'refund.failed'} event
   * @param {{ id: string, payment_id: string, amount?: number }} refund
   */
  async refundEvent(orderId, event, refund, log = logger) {
    const now = new Date();
    const outcome = await runTransaction(async (tx) => {
      const order = await ordersRepository.findById(orderId, { tx });
      const index = order?.raw.shares.findIndex((s) => s.razorpayPaymentId === refund.payment_id);
      if (!order || index === -1) return { status: 'not_found' };
      const share = order.raw.shares[index];
      const processed = event === 'refund.processed';
      const next = withRefundOutcome(
        share,
        { id: refund.id, status: processed ? 'processed' : 'failed' },
        now.toISOString(),
      );
      if (!next) return { status: 'already_processed' };
      const shares = order.raw.shares.slice();
      shares[index] = next;
      const progress = refundProgress(order, shares);
      await saveOrder(order, { shares, ...progress, updatedAt: now.toISOString() }, { tx });
      return {
        status: progress.status === ORDER_STATUS.REFUNDED ? 'refunded' : next.refundStatus,
        order,
        share: next,
        retry: !processed && !refundNeedsAttention(next),
      };
    });
    if (outcome.share) {
      const fields = {
        orderId,
        groupBookingId: outcome.order.splitGroupId ?? null,
        shareIndex: outcome.share.index,
        refundId: refund.id,
        paymentId: refund.payment_id,
        amountPaise: refund.amount ?? outcome.share.refundAmountPaise ?? null,
      };
      if (event === 'refund.processed')
        log.info(fields, 'Refund processed (confirmed by Razorpay)');
      else {
        log.error(
          { ...fields, willRetry: outcome.retry },
          outcome.retry
            ? 'REFUND FAILED at Razorpay: a new refund will be requested automatically'
            : 'REFUND FAILED at Razorpay: refund this payment manually',
        );
      }
    }
    return { status: outcome.status };
  },

  reconcileRefunds,

  /**
   * Group bookings: asks Razorpay whether the links of members not yet marked as paid were
   * paid (the payment_link.paid / payment.captured webhook was lost or is late) and records
   * those payments exactly like the webhook would. Idempotent.
   * @returns {Promise<{ status: 'skipped' | 'checked', paid: number, unknown: number }>}
   */
  async reconcileLinks(orderId, log = logger) {
    const order = await ordersRepository.findById(orderId);
    if (!order || !hasPaymentLinks(order)) return { status: 'skipped', paid: 0, unknown: 0 };
    let paid = 0;
    let unknown = 0;
    for (const share of order.raw.shares) {
      if (share.status === SHARE_STATUS.CAPTURED || !share.paymentLinkId) continue;
      let link;
      try {
        link = await getGateway().fetchPaymentLink(share.paymentLinkId);
      } catch (err) {
        unknown += 1;
        log.warn({ err, orderId, memberIndex: share.index }, 'Could not fetch a payment link');
        continue;
      }
      const payment = (link?.payments ?? []).find((p) => p?.status === 'captured' && p.paymentId);
      if (!payment) continue;
      const result = await orderLifecycle.paymentCaptured(
        {
          orderId,
          shareIndex: share.index,
          paymentId: payment.paymentId,
          amountPaise: payment.amountPaise,
          paidAt: payment.createdAt,
          razorpayOrderId: link.orderId,
        },
        log,
      );
      paid += 1;
      log.info(
        { orderId, memberIndex: share.index, paymentId: payment.paymentId, result: result.status },
        'Group payment found with Razorpay (reconciled)',
      );
    }
    return { status: 'checked', paid, unknown };
  },

  /**
   * Admin: requests the refunds the automatic retries gave up on again (attempts reset) and
   * checks initiated ones with Razorpay now. Never refunds a payment twice (refundShares).
   */
  async retryRefunds(orderId, log = logger) {
    const now = new Date();
    const reset = await runTransaction(async (tx) => {
      const order = await ordersRepository.findById(orderId, { tx });
      if (!order) return null;
      const shares = order.raw.shares.map((s) =>
        refundNeedsAttention(s) ? { ...s, refundAttempts: 0, refundClaimedAt: null } : s,
      );
      await saveOrder(
        order,
        { shares, open: shares.some(refundUnfinished), updatedAt: now.toISOString() },
        { tx },
      );
      return order;
    });
    if (!reset) return null;
    const refunded = await refundShares(orderId, {
      reason: reset.cancelReason ?? 'order closed',
      log,
      now,
    });
    const reconciled = await reconcileRefunds(orderId, { log, now, force: true });
    return { refunded: refunded.refunded, ...reconciled };
  },
};
