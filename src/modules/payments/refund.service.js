/**
 * Refund engine (outbox). A refund is first written to the payment's `refunds[]` in a
 * transaction (status "requested"), then sent to the gateway. A gateway error never loses a
 * refund: it goes back to "requested" with a later `nextAttemptAt`, and the payments job
 * retries it (exponential backoff) until it is processed, or marks it "failed" for an admin
 * after MAX_ATTEMPTS.
 *
 * Double refunds are prevented: before calling the gateway, the gateway's existing refunds on
 * the payment are searched for our refund key (a crash after the gateway call, before saving,
 * is then picked up instead of refunded again).
 */
import { randomUUID } from 'node:crypto';

import { runTransaction } from '#src/core/db/transaction.js';
import { BadRequestError, NotFoundError } from '#src/core/errors/index.js';
import { logger } from '#src/core/logger.js';

import { roleNotifications } from '#src/modules/notifications/role-notifications.js';

import { getGateway } from './gateways/index.js';
import { ledgerRepository, refundEntries } from './ledger.repository.js';
import {
  OPEN_REFUND_STATUSES,
  PAYMENT_STATUS,
  PAID_STATUSES,
  REFUND_STATUS,
  canTransition,
  isCountedRefund,
} from './payment.model.js';
import { paymentsRepository } from './payments.repository.js';
import { runHook } from './purposes.js';

export const MAX_REFUND_ATTEMPTS = 8;
/** Wait before attempt n+1 (minutes): 1, 5, 15, 60, 3h, 6h, 12h. */
const BACKOFF_MINUTES = [1, 5, 15, 60, 180, 360, 720];
/** A "processing" refund older than this was abandoned (crash) and may be retried. */
const STALE_PROCESSING_MS = 10 * 60_000;
/** An "initiated" refund not confirmed by webhook after this is checked with the gateway. */
const INITIATED_CHECK_MS = 30 * 60_000;

const iso = (d) => d.toISOString();

/** Amount still refundable on the payment's own capture. */
export function refundableBalance(payment) {
  const refunded = payment.refunds
    .filter((r) => r.gatewayPaymentId === payment.gatewayPaymentId && isCountedRefund(r))
    .reduce((sum, r) => sum + r.amountPaise, 0);
  return payment.amountPaise - refunded;
}

/** The customer's "refund completed" push, once per refund (never awaited, never throws). */
function notifyIfProcessed(payment, refund, log) {
  if (refund?.status !== REFUND_STATUS.PROCESSED) return;
  void roleNotifications.refundCompleted(
    {
      userUid: payment.userUid,
      paymentId: payment.id,
      refundId: refund.refundId,
      amountPaise: refund.amountPaise,
    },
    log,
  );
}

const openFlag = (refunds) => refunds.some((r) => OPEN_REFUND_STATUSES.includes(r.status));

/**
 * Adds a refund request to a payment (no I/O). Use the returned patch in the caller's
 * transaction, then call processRefund(paymentId, refund.refundId) after the commit.
 *
 * @param {object} payment  payment entity read in the same transaction
 * @param {{ amountPaise?: number, reason: string, initiatedBy?: string, instant?: boolean,
 *           gatewayPaymentId?: string }} input
 *   amountPaise: default = everything still refundable
 *   gatewayPaymentId: default = the payment's capture; another id refunds an extra capture
 * @returns {{ refund: object, patch: object }}
 */
export function addRefund(payment, input, now = new Date()) {
  const gatewayPaymentId = input.gatewayPaymentId ?? payment.gatewayPaymentId;
  const isOwnCapture = gatewayPaymentId === payment.gatewayPaymentId;
  if (!gatewayPaymentId) throw new BadRequestError('This payment has not been paid');
  if (isOwnCapture && !PAID_STATUSES.includes(payment.status)) {
    throw new BadRequestError('This payment has not been paid');
  }
  const available = isOwnCapture ? refundableBalance(payment) : input.amountPaise;
  const amountPaise = input.amountPaise ?? available;
  if (!Number.isSafeInteger(amountPaise) || amountPaise <= 0) {
    throw new BadRequestError('Refund amount must be a positive number of paise');
  }
  if (amountPaise > available) {
    throw new BadRequestError(`Only ${available} paise can still be refunded`);
  }
  const refund = {
    refundId: `rf_${randomUUID().replace(/-/g, '').slice(0, 20)}`,
    gatewayPaymentId,
    amountPaise,
    reason: String(input.reason).slice(0, 250),
    initiatedBy: input.initiatedBy ?? 'system',
    instant: input.instant ?? true,
    status: REFUND_STATUS.REQUESTED,
    gatewayRefundId: null,
    attempts: 0,
    nextAttemptAt: iso(now),
    lastError: null,
    requestedAt: iso(now),
    updatedAt: iso(now),
  };
  const refunds = [...payment.refunds, refund];
  return { refund, patch: { refunds, hasOpenRefund: true, updatedAt: iso(now) } };
}

/**
 * Applies `change(refund)` to one refund in a transaction and keeps the payment consistent:
 * open flag, refunded amount, status (refunded / partially_refunded) and the ledger.
 * @returns {Promise<{ payment: object, refund: object, changed: boolean } | null>}
 */
async function updateRefund(paymentId, refundId, change, now = new Date()) {
  return runTransaction(async (tx) => {
    const payment = await paymentsRepository.findById(paymentId, { tx });
    const before = payment?.refunds.find((r) => r.refundId === refundId);
    if (!before) return null;
    const after = change(before, payment);
    if (!after) return { payment, refund: before, changed: false };

    const refunds = payment.refunds.map((r) => (r.refundId === refundId ? after : r));
    const patch = { refunds, hasOpenRefund: openFlag(refunds), updatedAt: iso(now) };
    const newlyProcessed =
      before.status !== REFUND_STATUS.PROCESSED && after.status === REFUND_STATUS.PROCESSED;
    if (newlyProcessed && after.gatewayPaymentId === payment.gatewayPaymentId) {
      patch.refundedPaise = payment.refundedPaise + after.amountPaise;
      // A rejected payment is always refunded in full (whatever was captured, even an amount
      // that did not match the order); otherwise compare with the payment's amount.
      const fullyRefunded =
        payment.status === PAYMENT_STATUS.REJECTED
          ? !patch.hasOpenRefund
          : patch.refundedPaise >= payment.amountPaise;
      const target = fullyRefunded ? PAYMENT_STATUS.REFUNDED : PAYMENT_STATUS.PARTIALLY_REFUNDED;
      if (canTransition(payment.status, target)) patch.status = target;
    }
    await paymentsRepository.update(paymentId, patch, { tx });
    if (newlyProcessed) {
      await ledgerRepository.append(refundEntries(payment, after, payment.refundedPaise, now), {
        tx,
      });
    }
    return { payment: { ...payment, ...patch }, refund: after, changed: true };
  });
}

/** Moves a refund on after a gateway answer (or error). */
function afterGateway(refund, { gatewayRefund, error }, now) {
  if (gatewayRefund && gatewayRefund.status !== 'failed') {
    return {
      ...refund,
      status:
        gatewayRefund.status === 'processed' ? REFUND_STATUS.PROCESSED : REFUND_STATUS.INITIATED,
      gatewayRefundId: gatewayRefund.id,
      lastError: null,
      nextAttemptAt: null,
      updatedAt: iso(now),
    };
  }
  const message = error?.message ?? 'The gateway reported the refund as failed';
  if (refund.attempts >= MAX_REFUND_ATTEMPTS) {
    return {
      ...refund,
      status: REFUND_STATUS.FAILED,
      lastError: message.slice(0, 500),
      nextAttemptAt: null,
      updatedAt: iso(now),
    };
  }
  const wait = BACKOFF_MINUTES[Math.min(refund.attempts, BACKOFF_MINUTES.length) - 1] ?? 1;
  return {
    ...refund,
    status: REFUND_STATUS.REQUESTED,
    gatewayRefundId: null,
    lastError: message.slice(0, 500),
    nextAttemptAt: iso(new Date(now.getTime() + wait * 60_000)),
    updatedAt: iso(now),
  };
}

const isDue = (refund, now) =>
  (refund.status === REFUND_STATUS.REQUESTED &&
    (!refund.nextAttemptAt || new Date(refund.nextAttemptAt) <= now)) ||
  (refund.status === REFUND_STATUS.PROCESSING &&
    now.getTime() - new Date(refund.updatedAt).getTime() >= STALE_PROCESSING_MS);

export const refundService = {
  /**
   * Requests a refund and sends it right away (features and admin tools call this).
   * @returns {Promise<object>} the refund record after the first attempt
   */
  async refund(paymentId, input, { log = logger, now = new Date() } = {}) {
    const refund = await runTransaction(async (tx) => {
      const payment = await paymentsRepository.findById(paymentId, { tx });
      if (!payment) throw new NotFoundError('Payment not found');
      const added = addRefund(payment, input, now);
      await paymentsRepository.update(paymentId, added.patch, { tx });
      return added.refund;
    });
    return (await this.processRefund(paymentId, refund.refundId, { log })) ?? refund;
  },

  /**
   * Records a refund of `payment` inside the caller's transaction, without sending it: the
   * caller writes its own state change in the same transaction (e.g. a cancelled booking), so
   * the refund and that change exist together or not at all. After the commit, send it with
   * processRefund(); if that never happens (crash), runDue() sends it.
   * @param {object} payment read in `tx` (reads come before writes in a transaction)
   * @returns {Promise<object>} the refund record ("requested")
   */
  async request(payment, input, { tx, now = new Date() } = {}) {
    const { refund, patch } = addRefund(payment, input, now);
    await paymentsRepository.update(payment.id, patch, { tx });
    return refund;
  },

  /**
   * Sends one refund to the gateway if it is due. Safe to call concurrently and repeatedly.
   * @returns {Promise<object | null>} the refund record
   */
  async processRefund(paymentId, refundId, { log = logger, now = new Date() } = {}) {
    const claimed = await updateRefund(
      paymentId,
      refundId,
      (refund) =>
        isDue(refund, now)
          ? {
              ...refund,
              status: REFUND_STATUS.PROCESSING,
              attempts: refund.attempts + 1,
              updatedAt: iso(now),
            }
          : null,
      now,
    );
    if (!claimed?.changed) return claimed?.refund ?? null;
    const { payment, refund } = claimed;
    const gateway = getGateway(payment.gateway);

    let answer;
    try {
      const existing = (await gateway.listRefunds(refund.gatewayPaymentId)).find(
        (r) => gateway.refundKeyOf(r) === refundId && r.status !== 'failed',
      );
      answer = {
        gatewayRefund:
          existing ??
          (await gateway.refund(refund.gatewayPaymentId, {
            amountPaise: refund.amountPaise,
            reason: refund.reason,
            refundKey: refundId,
            instant: refund.instant,
            notes: { payment_id: paymentId, purpose: payment.purpose },
          })),
      };
    } catch (error) {
      answer = { error };
    }

    const done = await updateRefund(
      paymentId,
      refundId,
      (current) =>
        current.status === REFUND_STATUS.PROCESSING ? afterGateway(current, answer, now) : null,
      now,
    );
    const after = done?.refund ?? refund;
    if (answer.error) {
      const level = after.status === REFUND_STATUS.FAILED ? 'error' : 'warn';
      log[level](
        { err: answer.error, paymentId, refundId, attempts: after.attempts, status: after.status },
        after.status === REFUND_STATUS.FAILED
          ? 'REFUND GAVE UP after all retries: refund this payment manually'
          : 'Refund failed, will retry',
      );
    } else {
      log.info({ paymentId, refundId, status: after.status }, 'Refund sent to the gateway');
    }
    if (done?.changed) {
      await runHook(done.payment.purpose, 'onRefundUpdated', [done.payment, after, log], log);
      notifyIfProcessed(done.payment, after, log);
    }
    return after;
  },

  /**
   * Refund webhook (processed / failed). Refunds made outside the app (gateway dashboard) on
   * one of our payments are recorded too, so the payment and the ledger stay right.
   * @param {string} gatewayName
   * @param {import('./gateways/payment-gateway.js').GatewayRefund} gatewayRefund
   * @returns {Promise<{ status: string } | null>} null when the payment is not ours
   */
  async onGatewayRefund(gatewayName, gatewayRefund, { log = logger, now = new Date() } = {}) {
    const gateway = getGateway(gatewayName);
    const ownId = gatewayRefund.notes?.payment_id;
    const payment =
      (ownId && (await paymentsRepository.findById(ownId))) ||
      (await paymentsRepository.findByGatewayPaymentId(gatewayName, gatewayRefund.paymentId));
    if (!payment) return null;

    const key = gateway.refundKeyOf(gatewayRefund);
    let refundId = payment.refunds.find(
      (r) => r.refundId === key || (r.gatewayRefundId && r.gatewayRefundId === gatewayRefund.id),
    )?.refundId;

    if (!refundId) {
      if (gatewayRefund.status !== 'processed') return { status: 'ignored' };
      // Refunded from the gateway dashboard: record it as a processed refund.
      refundId = await runTransaction(async (tx) => {
        const fresh = await paymentsRepository.findById(payment.id, { tx });
        if (fresh.refunds.some((r) => r.gatewayRefundId === gatewayRefund.id)) return null;
        const record = {
          refundId: `rf_ext_${gatewayRefund.id}`.slice(0, 60),
          gatewayPaymentId: gatewayRefund.paymentId,
          amountPaise: gatewayRefund.amountPaise,
          reason: 'Refunded outside the app (gateway dashboard)',
          initiatedBy: 'gateway',
          instant: false,
          status: REFUND_STATUS.INITIATED,
          gatewayRefundId: gatewayRefund.id,
          attempts: 1,
          nextAttemptAt: null,
          lastError: null,
          requestedAt: iso(now),
          updatedAt: iso(now),
        };
        const refunds = [...fresh.refunds, record];
        await paymentsRepository.update(
          payment.id,
          { refunds, hasOpenRefund: true, updatedAt: iso(now) },
          { tx },
        );
        return record.refundId;
      });
      if (!refundId) return { status: 'already_recorded' };
    }

    const done = await updateRefund(
      payment.id,
      refundId,
      (current) => {
        if ([REFUND_STATUS.PROCESSED, REFUND_STATUS.FAILED].includes(current.status)) return null;
        if (gatewayRefund.status === 'processed') {
          return afterGateway(current, { gatewayRefund }, now);
        }
        if (gatewayRefund.status === 'failed' && current.gatewayRefundId === gatewayRefund.id) {
          // The gateway gave up on this refund: request a new one (with backoff).
          return afterGateway(current, { gatewayRefund }, now);
        }
        return null;
      },
      now,
    );
    if (done?.changed) {
      await runHook(done.payment.purpose, 'onRefundUpdated', [done.payment, done.refund, log], log);
      notifyIfProcessed(done.payment, done.refund, log);
    }
    return { status: done?.refund?.status ?? 'ignored' };
  },

  /** Job: retries due refunds and checks long-"initiated" ones with the gateway. */
  async runDue({ log = logger, now = new Date() } = {}) {
    const counts = { sent: 0, checked: 0 };
    for (const payment of await paymentsRepository.listWithOpenRefunds()) {
      for (const refund of payment.refunds) {
        if (isDue(refund, now)) {
          await this.processRefund(payment.id, refund.refundId, { log, now });
          counts.sent += 1;
        } else if (
          refund.status === REFUND_STATUS.INITIATED &&
          now.getTime() - new Date(refund.updatedAt).getTime() >= INITIATED_CHECK_MS
        ) {
          try {
            const gatewayRefund = (
              await getGateway(payment.gateway).listRefunds(refund.gatewayPaymentId)
            ).find((r) => r.id === refund.gatewayRefundId);
            if (gatewayRefund && gatewayRefund.status !== 'pending') {
              await this.onGatewayRefund(payment.gateway, gatewayRefund, { log, now });
            }
            counts.checked += 1;
          } catch (err) {
            log.warn({ err, paymentId: payment.id }, 'Could not check a refund with the gateway');
          }
        }
      }
    }
    return counts;
  },
};
