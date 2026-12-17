import { config } from '#src/config/index.js';
import { toIsoString } from '#src/core/db/dates.js';
import { runTransaction } from '#src/core/db/transaction.js';
import { BadRequestError, NotFoundError } from '#src/core/errors/index.js';
import { LOYALTY_TYPE } from '#src/modules/loyalty/loyalty.model.js';
import { loyaltyRepository } from '#src/modules/loyalty/loyalty.repository.js';
import { usersRepository } from '#src/modules/users/users.repository.js';

import { referralsRepository } from './referrals.repository.js';

export const referralsService = {
  /** The caller's referral code and the people they referred (old response shape). */
  async overview(userId) {
    const user = await usersRepository.findById(userId);
    if (!user) throw new NotFoundError('User not found');

    const referrals = await referralsRepository.listByReferrer(userId);
    const referralsHistory = await Promise.all(
      referrals.map(async (referral) => {
        const referee = referral.refereeId
          ? await usersRepository.findById(referral.refereeId)
          : null;
        return {
          ...referral.raw,
          refereeName: referee?.name || 'Unnamed User',
          timestamp: toIsoString(referral.raw.timestamp),
        };
      }),
    );
    return { referralCode: user.referralCode || null, referralsHistory };
  },

  /**
   * Applies a referral code for the caller (once per user): links both users, records the
   * referral and credits both with the configured bonus (REFERRAL_REFERRER_POINTS /
   * REFERRAL_REFEREE_POINTS), all in one transaction.
   */
  async apply(refereeId, rawCode) {
    const code = rawCode.trim().toUpperCase();
    const referrer = await usersRepository.findByReferralCode(code);
    if (!referrer) throw new BadRequestError('Invalid referral code');
    if (referrer.id === refereeId) throw new BadRequestError('You cannot refer yourself');

    const { referrerPoints, refereePoints } = config.loyalty;

    await runTransaction(async (tx) => {
      const referee = await usersRepository.findById(refereeId, { tx });
      if (!referee) throw new NotFoundError('User not found');
      if (referee.referredBy) throw new BadRequestError('You have already been referred');

      await usersRepository.update(refereeId, { referredBy: referrer.id }, { tx });
      const referralId = await referralsRepository.create(
        { referrerId: referrer.id, refereeId, code, status: 'completed' },
        { tx },
      );

      if (referrerPoints > 0) {
        await loyaltyRepository.incrementBalance(referrer.id, referrerPoints, { tx });
        await loyaltyRepository.addHistory(
          {
            userId: referrer.id,
            amount: referrerPoints,
            type: LOYALTY_TYPE.CREDIT,
            reason: `Referred ${referee.name || 'a new user'}`,
            context: { referralId },
          },
          { tx },
        );
      }
      if (refereePoints > 0) {
        await loyaltyRepository.incrementBalance(refereeId, refereePoints, { tx });
        await loyaltyRepository.addHistory(
          {
            userId: refereeId,
            amount: refereePoints,
            type: LOYALTY_TYPE.CREDIT,
            reason: 'Used referral code',
            context: { referralId },
          },
          { tx },
        );
      }
    });
  },
};
