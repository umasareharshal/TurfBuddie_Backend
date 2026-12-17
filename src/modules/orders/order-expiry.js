/**
 * BOOKING_HOLD_MINUTES expiry for orders, plus the retries that need no user action.
 *
 *   - background: start() runs sweep() every ORDER_SWEEP_INTERVAL_SECONDS (server.js only);
 *   - lazy: reading an order (refresh), the player's orders / cart, or a turf's booked slots
 *     (sweepSoon) expires what is due, so nothing depends on the timer alone.
 *
 * An unpaid order past its hold becomes "expired": slot holds removed, point / coupon
 * reservations dropped, authorized split shares captured and refunded at once (releaseAuthorized)
 * and any captured share refunded. Slot holds also stop blocking on their own at holdExpiresAt
 * (booking.model.js isHoldActive), so availability is right even before the sweep runs.
 *
 * Group bookings (payment links): at the deadline Razorpay is asked whether the unpaid
 * members' links were paid (lost webhooks); if everyone paid in time the booking is confirmed,
 * otherwise it expires: links cancelled, slot released, every captured payment refunded.
 * Refunds: failed requests are retried with a backoff, initiated ones are checked with
 * Razorpay until processed. All of this state is in the database, so a restart loses nothing.
 *
 * Every step is idempotent and transactional, so several server instances may sweep at once.
 */
import { config } from '#src/config/index.js';
import { runInBackground } from '#src/core/background.js';
import { logger } from '#src/core/logger.js';

import { captureRetryDue, orderLifecycle } from './order-lifecycle.js';
import {
  ORDER_STATUS,
  PAYABLE_STATUSES,
  PAYMENT_MODE,
  hasPaymentLinks,
  isLinkGroup,
} from './order.model.js';
import { ordersRepository } from './orders.repository.js';

const LAZY_THROTTLE_MS = 15_000;
const lastLazySweep = new Map();

const isDue = (order, now) =>
  PAYABLE_STATUSES.includes(order.status) &&
  (captureRetryDue(order, now) || order.holdExpiresAt.getTime() <= now.getTime());

export const orderExpiry = {
  /** Does the next step for one open order. @returns {Promise<{ status: string }>} */
  async process(order, log = logger, now = new Date()) {
    if (PAYABLE_STATUSES.includes(order.status)) {
      if (captureRetryDue(order, now)) return orderLifecycle.captureSplit(order.id, log, now);
      if (order.holdExpiresAt.getTime() <= now.getTime()) {
        // FULL: a payment whose webhook was lost confirms the order
        // instead of being expired and refunded.
        if (order.paymentMode === PAYMENT_MODE.FULL) {
          const synced = await orderLifecycle.reconcile(order.id, log);
          if (['confirmed', 'refunded'].includes(synced.status)) return synced;
        }
        // SPLIT through Checkout (the organizer): an authorization whose webhook was lost or
        // is late still counts if made in time (the last payment starts the capture).
        if (order.paymentMode === PAYMENT_MODE.SPLIT && !isLinkGroup(order)) {
          await orderLifecycle.reconcileShares(order.id, log);
          const fresh = await ordersRepository.findById(order.id);
          if (!fresh || !PAYABLE_STATUSES.includes(fresh.status)) {
            return { status: fresh?.status ?? 'not_found' };
          }
        }
        // Payment Links (group bookings, Split 'n Pay teammates): payments whose webhook was
        // lost still count if made in time.
        if (hasPaymentLinks(order)) {
          await orderLifecycle.reconcileLinks(order.id, log);
          const fresh = await ordersRepository.findById(order.id);
          if (!fresh || !PAYABLE_STATUSES.includes(fresh.status)) {
            return { status: fresh?.status ?? 'not_found' };
          }
        }
        return orderLifecycle.close(order.id, {
          target: ORDER_STATUS.EXPIRED,
          reason: 'payment not completed in time',
          now,
          log,
        });
      }
      return { status: 'waiting' };
    }
    // SPLIT: authorized payments the order does not use, still to capture and refund.
    const release = await orderLifecycle.releaseAuthorized(order.id, { log, now });
    const fresh =
      release.released || release.failed ? await ordersRepository.findById(order.id) : order;
    if (fresh?.status === ORDER_STATUS.REFUND_INITIATED) {
      await orderLifecycle.refundShares(order.id, {
        reason: fresh.cancelReason ?? 'order closed',
        log,
        now,
      });
      await orderLifecycle.reconcileRefunds(order.id, { log, now });
      return { status: 'refund_retried' };
    }
    return { status: release.released || release.failed ? 'release_retried' : 'skipped' };
  },

  /**
   * Processes the open orders (optionally only one player's or one turf's).
   * @returns {Promise<{ checked: number, results: Record<string, number> }>}
   */
  async sweep({ log = logger, now = new Date(), userUid = null, turfId = null } = {}) {
    const open = await ordersRepository.listOpen();
    const todo = open.filter(
      (o) => (!userUid || o.userUid === userUid) && (!turfId || o.turfId === turfId),
    );
    const results = {};
    for (const order of todo) {
      if (PAYABLE_STATUSES.includes(order.status) && !isDue(order, now)) continue;
      try {
        const { status } = await orderExpiry.process(order, log, now);
        results[status] = (results[status] ?? 0) + 1;
      } catch (err) {
        results.error = (results.error ?? 0) + 1;
        log.error({ err, orderId: order.id }, 'Order sweep step failed');
      }
    }
    if (Object.keys(results).length) log.info({ checked: todo.length, results }, 'Order sweep');
    return { checked: todo.length, results };
  },

  /** Lazy check for a read path: throttled, runs in the background, never throws. */
  sweepSoon(scope, log = logger) {
    const key = scope.userUid ? `u:${scope.userUid}` : `t:${scope.turfId}`;
    const last = lastLazySweep.get(key) ?? 0;
    if (Date.now() - last < LAZY_THROTTLE_MS) return;
    lastLazySweep.set(key, Date.now());
    if (lastLazySweep.size > 5000) lastLazySweep.clear();
    runInBackground(
      orderExpiry
        .sweep({ ...scope, log })
        .catch((err) => log.warn({ err, ...scope }, 'Lazy order sweep failed')),
    );
  },

  /** Lazy check for one order being read: expires / captures it when due, returns it fresh. */
  async refresh(order, log = logger, now = new Date()) {
    if (!isDue(order, now)) return order;
    await orderExpiry.process(order, log, now);
    return (await ordersRepository.findById(order.id)) ?? order;
  },

  /** Starts the background sweep. @returns {() => void} stop */
  start(log = logger) {
    const seconds = config.payments.orderSweepIntervalSeconds;
    if (!seconds) {
      log.info('Order sweep disabled (ORDER_SWEEP_INTERVAL_SECONDS=0)');
      return () => {};
    }
    let running = false;
    const timer = setInterval(() => {
      if (running) return;
      running = true;
      orderExpiry
        .sweep({ log })
        .catch((err) => log.error({ err }, 'Order sweep failed'))
        .finally(() => {
          running = false;
        });
    }, seconds * 1000);
    timer.unref();
    log.info({ intervalSeconds: seconds }, 'Order sweep started');
    return () => clearInterval(timer);
  },
};
