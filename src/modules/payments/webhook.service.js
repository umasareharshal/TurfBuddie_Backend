/**
 * Payment webhooks for every gateway: POST /api/payments/webhooks/:gateway. The webhook is
 * the only thing that completes a payment (apps never report success themselves; they read
 * GET /api/payments/:id). One URL serves every feature: the `payments` document found for the
 * event names its purpose, and that feature's handler (purposes.js) does the work.
 *
 *   1. the gateway verifies the signature and normalizes the event      (bad: 400)
 *   2. the event id is claimed in `paymentEvents`:
 *        processed before   -> 200 "duplicate" (nothing done again)
 *        being processed    -> 409, so the gateway delivers it again later (if the running
 *                              delivery fails, the retry does the work; if it succeeds, the
 *                              retry is a duplicate)
 *   3. the event is routed by type to the payment / refund engine
 *   4. success -> 200. A temporary error (database, gateway, bug, a 409 / 429) -> the claim is marked
 *      failed and 500 is returned, so the gateway retries (every step is idempotent). An event
 *      that can never succeed (a client error such as an order mismatch) -> 200 and the claim
 *      is marked "rejected" with the reason, for an admin to look at: retrying it for a day
 *      would change nothing and could get the webhook disabled.
 *
 * Events about payments made before the payments platform (no `payments` document) go to the
 * old Razorpay handler (payment-webhook.service.js) until every feature has moved over, so the
 * gateway's webhook URL can point here from day one.
 */
import { AppError, BadRequestError, ConflictError, NotFoundError } from '#src/core/errors/index.js';
import { logger } from '#src/core/logger.js';

import { InvalidWebhookError } from './gateways/payment-gateway.js';
import { getGateway } from './gateways/index.js';
import { paymentEventsRepository } from './payment-events.repository.js';
import { paymentService } from './payment.service.js';
import { paymentWebhookService as legacyWebhook } from './payment-webhook.service.js';
import { paymentsRepository } from './payments.repository.js';
import { refundService } from './refund.service.js';

/**
 * An error retrying cannot fix: a client error (400, 404...). Conflicts (409, e.g. "a capture
 * is being completed, try again") and rate limits (429) are temporary, like any 5xx or a bug.
 */
const isPermanent = (err) =>
  err instanceof AppError && err.statusCode < 500 && ![409, 429].includes(err.statusCode);

async function legacy(gateway, event, log) {
  if (gateway.name !== 'razorpay') return { status: 'ignored' };
  const result = await legacyWebhook.handle(event.raw, log);
  return { status: `legacy:${result.kind}:${result.status}` };
}

async function route(gateway, event, log) {
  switch (event.type) {
    case 'payment.authorized': {
      // Our orders capture automatically: payment.captured follows. Turf orders (manual
      // capture) have no `payments` document and are handled by the older handler.
      const orderId = event.payment?.orderId;
      const payment = orderId
        ? await paymentsRepository.findByGatewayOrderId(gateway.name, orderId)
        : null;
      return payment ? { status: 'awaiting_capture' } : legacy(gateway, event, log);
    }
    case 'payment.captured':
    case 'payment.failed': {
      const gp = event.payment;
      if (!gp?.orderId) return { status: 'ignored' };
      const payment = await paymentsRepository.findByGatewayOrderId(gateway.name, gp.orderId);
      if (!payment) return legacy(gateway, event, log);
      if (event.type === 'payment.failed') {
        return paymentService.recordFailedAttempt(payment, gp, { log });
      }
      // The event itself proves the capture; the entity may already say "refunded" (a later
      // snapshot or a redelivery after a refund). handleCapture is idempotent either way.
      const { payment: after } = await paymentService.handleCapture(
        payment,
        { ...gp, status: 'captured' },
        { log },
      );
      return { status: after.status };
    }
    case 'refund.processed':
    case 'refund.failed': {
      const result = await refundService.onGatewayRefund(gateway.name, event.refund, { log });
      return result ?? legacy(gateway, event, log);
    }
    default:
      // Orders API events (payment.authorized, payment_link.*) and older payments.
      return legacy(gateway, event, log);
  }
}

export const webhookService = {
  /**
   * @param {string} gatewayName
   * @param {Buffer} rawBody
   * @param {(name: string) => string | undefined} header
   * @returns {Promise<{ type: string, status: string }>}
   */
  async handle(gatewayName, rawBody, header, log = logger) {
    let gateway;
    try {
      gateway = getGateway(gatewayName);
    } catch {
      throw new NotFoundError('Unknown payment gateway');
    }
    let event;
    try {
      event = gateway.parseWebhook(rawBody, header);
    } catch (err) {
      if (err instanceof InvalidWebhookError) throw new BadRequestError('Invalid Signature');
      throw err;
    }

    if (event.eventId) {
      const claim = await paymentEventsRepository.claim(gateway.name, event.eventId, {
        type: event.gatewayType,
      });
      if (claim === 'processed') return { type: event.type, status: 'duplicate' };
      if (claim === 'in_progress') {
        throw new ConflictError('This event is already being processed; deliver it again later');
      }
    }
    const ids = {
      gatewayPaymentId: event.payment?.id ?? event.refund?.paymentId ?? null,
      gatewayOrderId: event.payment?.orderId ?? null,
      gatewayRefundId: event.refund?.id ?? null,
    };
    try {
      const { status } = await route(gateway, event, log);
      if (event.eventId) {
        await paymentEventsRepository.finish(gateway.name, event.eventId, {
          status: 'processed',
          outcome: status,
          ids,
        });
      }
      log.info({ type: event.gatewayType, ...ids, status }, 'Payment webhook processed');
      return { type: event.type, status };
    } catch (err) {
      const permanent = isPermanent(err);
      if (event.eventId) {
        await paymentEventsRepository
          .finish(gateway.name, event.eventId, {
            status: permanent ? 'rejected' : 'failed',
            error: err?.message,
            ids,
          })
          .catch(() => {});
      }
      if (!permanent) throw err; // 500: the gateway retries
      log.error(
        { err, type: event.gatewayType, ...ids },
        'Payment webhook rejected: it cannot be processed (needs an admin)',
      );
      return { type: event.type, status: 'rejected' };
    }
  },
};
