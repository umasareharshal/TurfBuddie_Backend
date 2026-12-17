/**
 * One direct refund through the gateway, for code that tracks its refunds itself: the Orders
 * API engine (orders/order-lifecycle.js, which records each share's refund and follows the
 * refund webhooks) and payments for retired checkouts. Payments made on the payments platform
 * are refunded by its refund engine (refund.service.js) instead, which retries.
 *
 * A failed refund never throws: it is logged as an error with the payment id so it can be
 * refunded by hand from the gateway's dashboard. Refunding an already refunded payment is
 * treated as done.
 */
import { logger } from '#src/core/logger.js';

import { getGateway } from './gateways/index.js';

const ALREADY_REFUNDED = /fully refunded|already been refunded/i;

/**
 * @param {string} paymentId
 * @param {{ reason: string, amountPaise?: number, speed?: 'normal' | 'optimum',
 *           notes?: Record<string, string>, log?: import('pino').Logger }} options
 * @returns {Promise<{ refunded: boolean, refundId: string | null, alreadyRefunded?: boolean,
 *   error?: string }>}
 */
export async function refundPayment(
  paymentId,
  { reason, amountPaise, speed, notes, log = logger },
) {
  try {
    const refund = await getGateway().refund(paymentId, {
      amountPaise,
      reason: String(reason ?? 'refund').slice(0, 250),
      notes,
      instant: speed === 'optimum',
    });
    log.warn({ paymentId, refundId: refund.id, reason }, 'Payment refunded');
    return { refunded: true, refundId: refund.id, alreadyRefunded: false };
  } catch (err) {
    if (ALREADY_REFUNDED.test(err?.message ?? '')) {
      log.warn({ paymentId, reason }, 'Payment was already refunded');
      return { refunded: true, refundId: null, alreadyRefunded: true };
    }
    log.error(
      { err, paymentId, reason },
      'AUTOMATIC REFUND FAILED: refund this payment manually in Razorpay',
    );
    return { refunded: false, refundId: null, error: err?.message ?? String(err) };
  }
}
