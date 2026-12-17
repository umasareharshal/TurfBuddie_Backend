/**
 * GET /api/payments/:paymentId - the only way an app learns how a payment ended. Apps poll it
 * after the gateway's checkout closes; they never report a payment themselves.
 *
 * Normally the webhook has already completed the payment and this is a plain read. While the
 * payment is still "created" the gateway is asked directly (at most once per CHECK_INTERVAL_MS
 * per payment, whatever the number of apps / instances polling), so a late or lost webhook
 * never leaves the customer waiting:
 *   - captured at the gateway -> handleCapture() (the same, idempotent path as the webhook)
 *   - nothing paid and past expiresAt -> the payment expires (the purpose releases its hold)
 * A gateway error never fails the read: the stored state is returned and the next poll retries.
 */
import {
  BadGatewayError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from '#src/core/errors/index.js';
import { logger } from '#src/core/logger.js';

import { PAYMENT_STATUS } from './payment.model.js';
import { paymentService } from './payment.service.js';
import { paymentsRepository } from './payments.repository.js';
import { reconcileService } from './reconcile.service.js';

/** Minimum time between two gateway checks of the same payment. */
export const CHECK_INTERVAL_MS = 10_000;

function dueForGatewayCheck(payment, now) {
  if (payment.status !== PAYMENT_STATUS.CREATED || !payment.gatewayOrderId) return false;
  const last = payment.gatewayCheckedAt?.getTime() ?? 0;
  return now.getTime() - last >= CHECK_INTERVAL_MS;
}

async function loadForViewer(paymentId, viewer) {
  const payment = await paymentsRepository.findById(paymentId);
  if (!payment) throw new NotFoundError('Payment not found');
  if (!viewer?.isAdmin && payment.userUid && payment.userUid !== viewer?.uid) {
    throw new ForbiddenError('This is not your payment');
  }
  return payment;
}

export const paymentStatusService = {
  /**
   * The payer (or an admin) reads a payment.
   * @returns {Promise<{ payment: object, result: unknown }>}
   */
  async getForViewer(paymentId, viewer, { log = logger, now = new Date() } = {}) {
    let payment = await loadForViewer(paymentId, viewer);

    if (dueForGatewayCheck(payment, now)) {
      try {
        // Stamp first, so parallel polls do not all call the gateway.
        await paymentsRepository.update(payment.id, { gatewayCheckedAt: now.toISOString() });
        const outcome = await reconcileService.reconcile(payment, { log, now });
        if (outcome !== 'unchanged' && outcome !== 'waiting') {
          log.info({ paymentId, outcome }, 'Payment completed by a status check');
        }
        payment = await paymentsRepository.findById(paymentId);
      } catch (err) {
        log.warn({ err, paymentId }, 'Gateway status check failed; returning the stored state');
      }
    }
    return paymentService.view(payment);
  },

  /**
   * POST /api/payments/:paymentId/cancel - the payer closed the checkout without paying, so
   * what the payment holds (a tournament seat, a trial time, a batch place) is released now
   * instead of at expiresAt. The gateway is asked first, because closing the checkout does not
   * prove nothing was paid (a UPI payment approved in the bank app, a network error):
   *   captured   -> completed as usual (not cancelled); the answer shows the final status
   *   authorized -> 409: the payment is being completed; the app keeps polling
   *   nothing    -> expired with cancelledAt; the purpose's onExpired releases the hold
   * A payment that is no longer "created" is returned unchanged (idempotent). If the gateway
   * cannot be asked, nothing is cancelled (502): the hold still ends at expiresAt.
   * Gateway orders cannot be closed, so a payment that still arrives later is processed like
   * any late payment: fulfilled if the place is still free, otherwise refunded in full.
   */
  async cancelForViewer(paymentId, viewer, { log = logger, now = new Date() } = {}) {
    const payment = await loadForViewer(paymentId, viewer);
    if (payment.status === PAYMENT_STATUS.CREATED && payment.gatewayOrderId) {
      let outcome;
      try {
        outcome = await reconcileService.reconcile(payment, { log, now, expire: false });
      } catch (err) {
        log.warn({ err, paymentId }, 'Could not check the gateway before cancelling');
        throw new BadGatewayError('Could not cancel the payment right now. Please try again.');
      }
      if (outcome === 'waiting') {
        throw new ConflictError('The payment is being completed. Check its status in a moment.');
      }
    }
    if ((await paymentsRepository.findById(paymentId)).status === PAYMENT_STATUS.CREATED) {
      if (await paymentService.expire(paymentId, { log, now, cancelled: true })) {
        log.info({ paymentId, purpose: payment.purpose }, 'Payment cancelled by the payer');
      }
    }
    return paymentService.view(await paymentsRepository.findById(paymentId));
  },
};
