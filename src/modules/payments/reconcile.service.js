/**
 * Payments housekeeping, run every 5 minutes by `npm run payments:jobs`:
 *
 *   - unpaid payments past expiresAt: ask the gateway first (the app may have closed and the
 *     webhook may be late or lost); a captured payment is processed, otherwise the payment
 *     expires and its purpose releases the hold
 *   - recently expired payments: checked once more, in case money arrived late
 *   - refunds: due retries are sent, long-pending ones are checked with the gateway
 */
import { logger } from '#src/core/logger.js';

import { getGateway } from './gateways/index.js';
import { PAYMENT_STATUS } from './payment.model.js';
import { paymentService } from './payment.service.js';
import { paymentsRepository } from './payments.repository.js';
import { refundService } from './refund.service.js';

/** Expired payments are re-checked with the gateway for this long. */
const LATE_CAPTURE_WINDOW_MS = 60 * 60_000;

export const reconcileService = {
  /**
   * Brings one payment in line with the gateway.
   * @returns {Promise<'captured' | 'waiting' | 'expired' | 'unchanged'>}
   */
  async reconcile(payment, { log = logger, now = new Date(), expire = true } = {}) {
    if (payment.gatewayOrderId) {
      const attempts = await getGateway(payment.gateway).listOrderPayments(payment.gatewayOrderId);
      const captured = attempts.filter((a) => a.status === 'captured');
      for (const gatewayPayment of captured) {
        const fresh = await paymentsRepository.findById(payment.id);
        await paymentService.handleCapture(fresh, gatewayPayment, { log, now });
      }
      if (captured.length) return 'captured';
      if (attempts.some((a) => a.status === 'authorized')) return 'waiting';
    }
    if (expire && payment.status === PAYMENT_STATUS.CREATED && payment.expiresAt <= now) {
      return (await paymentService.expire(payment.id, { log, now })) ? 'expired' : 'unchanged';
    }
    return 'unchanged';
  },

  async runDueJobs({ log = logger, now = new Date() } = {}) {
    const counts = { expired: 0, capturedLate: 0, waiting: 0, errors: 0 };
    const check = async (payment, options) => {
      try {
        const result = await this.reconcile(payment, { log, now, ...options });
        if (result === 'expired') counts.expired += 1;
        if (result === 'captured') counts.capturedLate += 1;
        if (result === 'waiting') counts.waiting += 1;
      } catch (err) {
        counts.errors += 1;
        log.error({ err, paymentId: payment.id }, 'Could not reconcile a payment');
      }
    };

    for (const payment of await paymentsRepository.listByStatus(PAYMENT_STATUS.CREATED)) {
      if (payment.expiresAt && payment.expiresAt <= now) await check(payment);
    }
    for (const payment of await paymentsRepository.listByStatus(PAYMENT_STATUS.EXPIRED)) {
      const age = now.getTime() - (payment.expiresAt?.getTime() ?? 0);
      if (age <= LATE_CAPTURE_WINDOW_MS) await check(payment, { expire: false });
    }
    const refunds = await refundService.runDue({ log, now });
    return { ...counts, refundsSent: refunds.sent, refundsChecked: refunds.checked };
  },
};
