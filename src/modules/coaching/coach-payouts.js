/**
 * Coach money (chunk 3a): commission per coach and the coach's share of each plan payment.
 *
 * Coaches are paid by hand for now (like turf owners), not through Razorpay Route. Every
 * captured plan payment records the coach's share (`coachShare`, transfer status "none" = owed).
 * An admin pays the coach outside the app and marks the payment "paid_offline".
 *
 * Refunds: the commission is not returned (client rule), so a customer's refund comes out of
 * the coach's share. Not paid yet: the share is reduced. Already paid: the amount is flagged
 * for the admin to recover from the coach.
 */
import { runTransaction } from '#src/core/db/transaction.js';
import { BadRequestError, ConflictError, NotFoundError } from '#src/core/errors/index.js';
import { logger } from '#src/core/logger.js';

import { coachesRepository } from './coaches.repository.js';
import { PLAN_PAYMENT_STATUS, REVERSAL_STATUS, TRANSFER_STATUS } from './plan.model.js';
import { plansRepository } from './plans.repository.js';
import { trialsRepository } from './trials.repository.js';

async function coachOrThrow(coachId) {
  const coach = await coachesRepository.findById(coachId);
  if (!coach) throw new NotFoundError('Coach not found');
  return coach;
}

export const coachPayouts = {
  /**
   * The coach's commissions: plans (₹ per student per month) and paid trials (%; the coach's
   * own, else the trial settings' default).
   */
  async finance(coachId) {
    const [finance, settings] = await Promise.all([
      plansRepository.findFinance(coachId),
      trialsRepository.getSettings(),
    ]);
    const own = finance?.trialCommissionPercent;
    return {
      commissionPerStudentMonth: finance?.commissionPerStudentMonth ?? null,
      trialCommissionPercent: typeof own === 'number' ? own : settings.trialCommissionPercent,
      trialCommissionSource: typeof own === 'number' ? 'coach' : 'default',
    };
  },

  /**
   * Admin sets the coach's % of each paid trial TurfBuddie keeps (null: back to the default).
   * Applies to trials booked from now on; booked trials keep their %.
   */
  async setTrialCommission(coachId, percent, adminUid) {
    await coachOrThrow(coachId);
    await plansRepository.saveFinance(coachId, {
      trialCommissionPercent: percent,
      trialCommissionUpdatedBy: adminUid,
      trialCommissionUpdatedAt: new Date(),
    });
    return this.finance(coachId);
  },

  /**
   * Admin sets the commission (₹ per student per month). Refused when it would leave the coach
   * nothing on one of their active plans.
   */
  async setCommission(coachId, amount, adminUid) {
    await coachOrThrow(coachId);
    const plans = (await plansRepository.listPlansByCoach(coachId)).filter((p) => p.active);
    const tooLow = plans.flatMap((p) =>
      p.prices
        .filter((o) => o.price - amount * o.months < 1)
        .map((o) => `${p.name} (${o.months} month${o.months > 1 ? 's' : ''}: ₹${o.price})`),
    );
    if (tooLow.length) {
      throw new BadRequestError(
        `The commission would be more than the price of: ${tooLow.join(', ')}. Lower the commission or ask the coach to change the price.`,
      );
    }
    await plansRepository.saveFinance(coachId, {
      commissionPerStudentMonth: amount,
      commissionUpdatedBy: adminUid,
      commissionUpdatedAt: new Date(),
    });
    return this.finance(coachId);
  },

  /**
   * A customer was refunded `amount` (₹) of a payment: take it from the coach's share, at most
   * the whole share. Not paid to the coach yet: the share is reduced. Paid: recover by hand.
   * @returns {Promise<{ status: string, amount: number }>}
   */
  async recoverRefund(planPaymentId, amount, log = logger) {
    const result = await runTransaction(async (tx) => {
      const payment = await plansRepository.findPayment(planPaymentId, { tx });
      if (!payment) return { status: 'not_found', amount: 0 };
      const take = Math.min(Math.round(amount), payment.coachShare);
      if (take <= 0) return { status: 'none', amount: 0 };
      if (payment.transferStatus === TRANSFER_STATUS.PAID_OFFLINE) {
        await plansRepository.updatePayment(
          payment.id,
          {
            reversalStatus: REVERSAL_STATUS.MANUAL,
            reversalAmount: take,
            reversalError: 'The coach was already paid: recover this amount from the coach',
          },
          { tx },
        );
        return { status: REVERSAL_STATUS.MANUAL, amount: take };
      }
      const left = payment.coachShare - take;
      await plansRepository.updatePayment(
        payment.id,
        {
          coachShare: left,
          coachSharePaise: left * 100,
          ...(left === 0 && { transferStatus: TRANSFER_STATUS.NOT_NEEDED }),
          reversalStatus: REVERSAL_STATUS.REDUCED,
          reversalAmount: take,
        },
        { tx },
      );
      return { status: REVERSAL_STATUS.REDUCED, amount: take };
    });
    if (result.status === REVERSAL_STATUS.MANUAL) {
      log.warn({ planPaymentId, amount: result.amount }, 'Refund to recover from a paid coach');
    }
    return result;
  },

  /** Admin paid the coach's share by hand (bank transfer, UPI, cash). */
  async markPaidOffline(planPaymentId, note, adminUid, now = new Date()) {
    const payment = await plansRepository.findPayment(planPaymentId);
    if (!payment) throw new NotFoundError('Payment not found');
    if (payment.status !== PLAN_PAYMENT_STATUS.CAPTURED) {
      throw new ConflictError('This payment was not captured.');
    }
    if (payment.transferStatus === TRANSFER_STATUS.PAID_OFFLINE) {
      throw new ConflictError('The coach was already paid for this payment.');
    }
    if (payment.transferStatus === TRANSFER_STATUS.NOT_NEEDED || payment.coachShare <= 0) {
      throw new ConflictError('Nothing is owed to the coach for this payment.');
    }
    await plansRepository.updatePayment(payment.id, {
      transferStatus: TRANSFER_STATUS.PAID_OFFLINE,
      transferNote: `${note} (by ${adminUid})`.slice(0, 300),
      transferAt: now,
    });
    return plansRepository.findPayment(planPaymentId);
  },
};
