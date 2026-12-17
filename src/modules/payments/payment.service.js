/**
 * Payments platform: one way to take money for anything (turf booking, split share, tournament,
 * coaching). Features never call a gateway themselves:
 *
 *   1. prepare()      inside the feature's own transaction (where it holds the slot / seat):
 *                     writes the payment "created", returns its id
 *   2. openCheckout() creates the gateway order; returns what the app needs to pay
 *   (or create() = 1 + 2 when there is nothing to hold)
 *   3. The app pays and then only reads GET /api/payments/:id (payment-status.service.js);
 *      the app's word is never trusted. The gateway's webhook (webhook.service.js) - or, when
 *      it is late, a status check with the gateway (reconcile.service.js) - calls
 *      handleCapture(), which is idempotent: in ONE transaction it marks the payment and calls
 *      the purpose's fulfil() (confirm the booking...). If fulfil() rejects, the payment is
 *      refunded in full automatically (refund.service.js).
 *   4. Never paid: the payments job (or a status read) asks the gateway (a capture may have
 *      been missed), then expires the payment and calls the purpose's onExpired().
 */
import { runTransaction } from '#src/core/db/transaction.js';
import { BadGatewayError, BadRequestError, NotFoundError } from '#src/core/errors/index.js';
import { logger } from '#src/core/logger.js';
import { config } from '#src/config/index.js';

import { getGateway } from './gateways/index.js';
import { ledgerRepository, paymentEntries } from './ledger.repository.js';
import { isPaise } from './money.js';
import {
  AWAITING_CAPTURE_STATUSES,
  PAYMENT_STATUS,
  assertTransition,
  breakdownSchema,
  publicPayment,
} from './payment.model.js';
import { paymentsRepository } from './payments.repository.js';
import { getPurpose, hasPurpose, runHook } from './purposes.js';
import { addRefund, refundService } from './refund.service.js';

const iso = (d) => d.toISOString();

/** Everything the app needs to open the gateway's checkout. */
function checkoutOf(payment, gateway) {
  return {
    paymentId: payment.id,
    gateway: gateway.name,
    amountPaise: payment.amountPaise,
    currency: payment.currency,
    expiresAt: payment.expiresAt instanceof Date ? iso(payment.expiresAt) : payment.expiresAt,
    checkout: gateway.checkoutParams({
      gatewayOrderId: payment.gatewayOrderId,
      amountPaise: payment.amountPaise,
      currency: payment.currency,
    }),
  };
}

async function sendRefundsAfterCommit(paymentId, refundIds, log) {
  for (const refundId of refundIds) {
    await refundService.processRefund(paymentId, refundId, { log });
  }
}

export const paymentService = {
  /**
   * Writes a new payment ("created"). Call it inside the transaction that holds whatever is
   * being paid for, so the hold and the payment exist together or not at all.
   *
   * @param {{ purpose: string, referenceId: string, referenceSubId?: string, userUid?: string,
   *           amountPaise: number, breakdown?: object, metadata?: Record<string, string | number | boolean>,
   *           expiresAt: Date, gateway?: string }} input
   * @param {{ tx?: import('firebase-admin/firestore').Transaction, now?: Date, id?: string }} [options]
   * @returns {Promise<string>} the payment id
   */
  async prepare(input, { tx, now = new Date(), id } = {}) {
    if (!hasPurpose(input.purpose)) throw new Error(`Unknown payment purpose "${input.purpose}"`);
    if (!isPaise(input.amountPaise) || input.amountPaise < 100) {
      throw new BadRequestError('Payment amount must be at least ₹1');
    }
    if (!(input.expiresAt instanceof Date) || input.expiresAt <= now) {
      throw new Error('A payment needs an expiresAt in the future');
    }
    const paymentId = id ?? paymentsRepository.newId();
    await paymentsRepository.create(
      paymentId,
      {
        purpose: input.purpose,
        referenceId: input.referenceId,
        referenceSubId: input.referenceSubId ?? null,
        userUid: input.userUid ?? null,
        amountPaise: input.amountPaise,
        currency: config.payments.currency,
        breakdown: breakdownSchema.parse(input.breakdown ?? { basePaise: input.amountPaise }),
        metadata: input.metadata ?? {},
        gateway: input.gateway ?? getGateway().name,
        gatewayOrderId: null,
        gatewayPaymentId: null,
        status: PAYMENT_STATUS.CREATED,
        rejectReason: null,
        failedAttempts: [],
        refunds: [],
        refundedPaise: 0,
        hasOpenRefund: false,
        expiresAt: iso(input.expiresAt),
        paidAt: null,
        createdAt: iso(now),
        updatedAt: iso(now),
      },
      { tx },
    );
    return paymentId;
  },

  /**
   * Creates the gateway order for a prepared payment. If the gateway fails, the payment is
   * marked "failed", the purpose's onExpired() releases the hold, and 502 is thrown.
   * Calling it again for a payment that already has an order returns the same checkout.
   */
  async openCheckout(paymentId, { log = logger } = {}) {
    const payment = await paymentsRepository.findById(paymentId);
    if (!payment) throw new NotFoundError('Payment not found');
    const gateway = getGateway(payment.gateway);
    if (payment.gatewayOrderId) return checkoutOf(payment, gateway);
    if (payment.status !== PAYMENT_STATUS.CREATED) {
      throw new BadRequestError(`This payment is ${payment.status}`);
    }

    let order;
    try {
      order = await gateway.createOrder({
        amountPaise: payment.amountPaise,
        currency: payment.currency,
        reference: payment.id,
        notes: { payment_id: payment.id, purpose: payment.purpose },
      });
    } catch (err) {
      log.error({ err, paymentId }, 'Could not create the gateway order');
      const failed = await runTransaction(async (tx) => {
        const fresh = await paymentsRepository.findById(paymentId, { tx });
        if (fresh.status !== PAYMENT_STATUS.CREATED || fresh.gatewayOrderId) return null;
        assertTransition(fresh.status, PAYMENT_STATUS.FAILED);
        await paymentsRepository.update(
          paymentId,
          { status: PAYMENT_STATUS.FAILED, updatedAt: iso(new Date()) },
          { tx },
        );
        return fresh;
      });
      if (failed) await runHook(failed.purpose, 'onExpired', [failed, log], log);
      throw new BadGatewayError('Could not start the payment. Please try again.');
    }

    await paymentsRepository.update(paymentId, {
      gatewayOrderId: order.gatewayOrderId,
      updatedAt: iso(new Date()),
    });
    return checkoutOf({ ...payment, gatewayOrderId: order.gatewayOrderId }, gateway);
  },

  /** prepare() + openCheckout(), for purposes that hold nothing. */
  async create(input, { log = logger, now = new Date() } = {}) {
    const paymentId = await this.prepare(input, { now });
    return this.openCheckout(paymentId, { log });
  },

  /**
   * A captured gateway payment (from the webhook, a status check or the job). Idempotent.
   * @param {object} payment
   * @param {import('./gateways/payment-gateway.js').GatewayPayment} gatewayPayment
   * @returns {Promise<{ payment: object, result: unknown }>}
   */
  async handleCapture(payment, gatewayPayment, { log = logger, now = new Date() } = {}) {
    if (gatewayPayment.status !== 'captured') {
      throw new Error(`handleCapture called with a ${gatewayPayment.status} payment`);
    }
    if (gatewayPayment.orderId !== payment.gatewayOrderId) {
      throw new BadRequestError('The payment does not belong to this order');
    }

    const outcome = await runTransaction(async (tx) => {
      const p = await paymentsRepository.findById(payment.id, { tx });
      if (p.gatewayPaymentId === gatewayPayment.id) return { kind: 'already', payment: p };

      if (!AWAITING_CAPTURE_STATUSES.includes(p.status)) {
        // A second successful payment on the same order: refund the extra one.
        if (p.refunds.some((r) => r.gatewayPaymentId === gatewayPayment.id)) {
          return { kind: 'already', payment: p };
        }
        const { refund, patch } = addRefund(
          p,
          {
            gatewayPaymentId: gatewayPayment.id,
            amountPaise: gatewayPayment.amountPaise,
            reason: 'Paid twice for the same order',
          },
          now,
        );
        await paymentsRepository.update(p.id, patch, { tx });
        return { kind: 'extra', payment: p, refundIds: [refund.refundId] };
      }

      const amountOk =
        gatewayPayment.amountPaise === p.amountPaise && gatewayPayment.currency === p.currency;
      const decision = amountOk
        ? await getPurpose(p.purpose).fulfil(p, { tx, gatewayPayment, now })
        : { reject: 'Paid amount does not match the order' };

      const paid = {
        gatewayPaymentId: gatewayPayment.id,
        paidAt: iso(now),
        updatedAt: iso(now),
      };
      if (decision?.ok) {
        assertTransition(p.status, PAYMENT_STATUS.FULFILLED);
        await paymentsRepository.update(
          p.id,
          { ...paid, status: PAYMENT_STATUS.FULFILLED },
          { tx },
        );
        await ledgerRepository.append(paymentEntries(p, now), { tx });
        return {
          kind: 'fulfilled',
          payment: { ...p, ...paid, status: PAYMENT_STATUS.FULFILLED },
          result: decision.result ?? null,
        };
      }

      const reason = String(decision?.reject ?? 'Could not complete the purchase').slice(0, 250);
      assertTransition(p.status, PAYMENT_STATUS.REJECTED);
      const rejected = { ...p, ...paid, status: PAYMENT_STATUS.REJECTED, rejectReason: reason };
      const { refund, patch } = addRefund(
        rejected,
        { amountPaise: gatewayPayment.amountPaise, reason },
        now,
      );
      await paymentsRepository.update(
        p.id,
        { ...paid, status: PAYMENT_STATUS.REJECTED, rejectReason: reason, ...patch },
        { tx },
      );
      await ledgerRepository.append(
        paymentEntries({ ...rejected, breakdown: {} }, now), // money in; the refund takes it out
        { tx },
      );
      return {
        kind: 'rejected',
        payment: { ...rejected, ...patch },
        reason,
        refundIds: [refund.refundId],
      };
    });

    if (outcome.refundIds) await sendRefundsAfterCommit(payment.id, outcome.refundIds, log);
    log.info(
      { paymentId: payment.id, purpose: payment.purpose, outcome: outcome.kind },
      'Payment capture processed',
    );

    if (outcome.kind === 'fulfilled') {
      await runHook(payment.purpose, 'onFulfilled', [outcome.payment, outcome.result, log], log);
      return { payment: publicPayment(outcome.payment), result: outcome.result };
    }
    if (outcome.kind === 'rejected') {
      await runHook(payment.purpose, 'onRejected', [outcome.payment, outcome.reason, log], log);
      const fresh = await paymentsRepository.findById(payment.id);
      return { payment: publicPayment(fresh), result: null };
    }
    return this.view(await paymentsRepository.findById(payment.id));
  },

  /** A failed attempt (wrong PIN, bank decline...). The customer may retry on the same order. */
  async recordFailedAttempt(payment, gatewayPayment, { log = logger, now = new Date() } = {}) {
    const attempt = await runTransaction(async (tx) => {
      const p = await paymentsRepository.findById(payment.id, { tx });
      if (p.failedAttempts.some((a) => a.gatewayPaymentId === gatewayPayment.id)) return null;
      const entry = {
        gatewayPaymentId: gatewayPayment.id,
        reason: gatewayPayment.errorReason?.slice(0, 500) ?? null,
        at: iso(now),
      };
      await paymentsRepository.update(
        p.id,
        { failedAttempts: [...p.failedAttempts, entry].slice(-20), updatedAt: iso(now) },
        { tx },
      );
      return { payment: p, entry };
    });
    if (attempt) {
      await runHook(payment.purpose, 'onFailed', [attempt.payment, attempt.entry, log], log);
    }
    return { status: attempt ? 'recorded' : 'already_recorded' };
  },

  /**
   * Marks an unpaid payment expired and releases what it held (the purpose's onExpired).
   * `cancelled`: the payer closed the checkout (cancelledAt is recorded).
   */
  async expire(paymentId, { log = logger, now = new Date(), cancelled = false } = {}) {
    const expired = await runTransaction(async (tx) => {
      const p = await paymentsRepository.findById(paymentId, { tx });
      if (p?.status !== PAYMENT_STATUS.CREATED) return null;
      const patch = {
        status: PAYMENT_STATUS.EXPIRED,
        ...(cancelled && { cancelledAt: iso(now) }),
        updatedAt: iso(now),
      };
      await paymentsRepository.update(paymentId, patch, { tx });
      return { ...p, ...patch, ...(cancelled && { cancelledAt: now }) };
    });
    if (expired) await runHook(expired.purpose, 'onExpired', [expired, log], log);
    return Boolean(expired);
  },

  /** Payment + purpose result, for a status read. */
  async view(payment) {
    const result =
      payment.status === PAYMENT_STATUS.FULFILLED
        ? ((await runHook(payment.purpose, 'getResult', [payment], logger)) ?? null)
        : null;
    return { payment: publicPayment(payment), result };
  },
};
