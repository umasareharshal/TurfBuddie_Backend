import { config } from '#src/config/index.js';
import { runTransaction } from '#src/core/db/transaction.js';
import { BadRequestError, ConflictError } from '#src/core/errors/index.js';
import { isBlocking } from '#src/modules/bookings/booking.model.js';
import { bookingsRepository } from '#src/modules/bookings/bookings.repository.js';
import { heldPoints } from '#src/modules/payments/holds.js';

import { LOYALTY_TYPE } from './loyalty.model.js';
import { loyaltyRepository } from './loyalty.repository.js';

/**
 * One history entry per payment, with a fixed id: the transaction reads it first, so the same
 * payment can never be credited twice (even with parallel requests).
 */
export const bookingCreditId = (paymentId) => `bookingPoints_${paymentId}`;

/** One history entry per Fill My Squad listing (fixed id, like bookings). */
export const squadPlayCreditId = (listingId) => `squadPlay_${listingId}`;

export const loyaltyService = {
  async balance(userId) {
    return (await loyaltyRepository.getBalance(userId)).balance;
  },

  /** History as stored (old response shape), newest first. */
  async history(userId) {
    const entries = await loyaltyRepository.listHistory(userId);
    return entries.map((entry) => entry.raw);
  },

  /**
   * Credits points for a paid booking. The client no longer decides the amount: points =
   * number of the caller's active bookings paid with `paymentId` x 25.
   * @returns {Promise<number>} points added
   */
  async creditBooking(userId, paymentId) {
    const bookings = (await bookingsRepository.listByUser(userId)).filter(
      (b) => b.transactionId === paymentId && isBlocking(b),
    );
    if (bookings.length === 0) throw new BadRequestError('No paid booking found for this payment.');
    const points = bookings.length * config.loyalty.pointsPerBookedSlot;

    await runTransaction(async (tx) => {
      const alreadyCredited = await loyaltyRepository.findHistoryEntry(bookingCreditId(paymentId), {
        tx,
      });
      if (alreadyCredited) throw new ConflictError('Points for this payment were already added.');
      const { balance } = await loyaltyRepository.getBalance(userId, { tx });

      await loyaltyRepository.setBalance(userId, balance + points, { tx });
      await loyaltyRepository.addHistory(
        {
          userId,
          amount: points,
          type: LOYALTY_TYPE.CREDIT,
          reason: 'Turf booking',
          transactionId: paymentId,
        },
        { id: bookingCreditId(paymentId), tx },
      );
    });
    return points;
  },

  /**
   * Credits a player who showed up for a Fill My Squad game. Writes only (no reads), so it can
   * run inside the caller's transaction after all its reads; the caller makes sure each listing
   * is reported once, and the fixed history id keeps a single entry per listing anyway.
   * @returns {Promise<number>} points added (0 when switched off)
   */
  async creditSquadPlay(playerId, listingId, { tx } = {}) {
    const points = config.loyalty.pointsPerSquadPlay;
    if (points <= 0) return 0;
    await loyaltyRepository.incrementBalance(playerId, points, { tx });
    await loyaltyRepository.addHistory(
      {
        userId: playerId,
        amount: points,
        type: LOYALTY_TYPE.CREDIT,
        reason: 'Played in Fill My Squad',
        context: { listingId },
      },
      { id: squadPlayCreditId(listingId), tx },
    );
    return points;
  },

  /** Balance and the part of it not reserved by checkouts that are being paid. */
  async summary(userId, now = new Date()) {
    const { balance, holds } = await loyaltyRepository.getAccount(userId);
    return { balance, available: Math.max(0, balance - heldPoints(holds, now)) };
  },

  /** @returns {Promise<number>} points redeemed */
  async redeem(userId, points) {
    await runTransaction(async (tx) => {
      const { exists, balance, holds } = await loyaltyRepository.getAccount(userId, { tx });
      if (!exists) throw new BadRequestError('User does not have a loyalty account.');
      // Points reserved by a checkout being paid cannot be spent twice.
      if (balance - heldPoints(holds) < points) {
        throw new BadRequestError('Insufficient loyalty points.');
      }

      await loyaltyRepository.setBalance(userId, balance - points, { tx });
      await loyaltyRepository.addHistory(
        { userId, amount: points, type: LOYALTY_TYPE.DEBIT, reason: 'Redeemed for discount' },
        { tx },
      );
    });
    return points;
  },
};
