/**
 * Player profile set-up shared by every phone login (WhatsApp OTP and Firebase SMS auth).
 * Same documents as the Next.js app: `users/{uid}` + 25 welcome points in `loyalty_points`
 * and `loyalty_history`. Existing profiles and balances are never overwritten.
 */
import { randomInt } from 'node:crypto';

import { FieldValue, Timestamp } from 'firebase-admin/firestore';

import { runTransaction } from '#src/core/db/transaction.js';
import { LOYALTY_TYPE } from '#src/modules/loyalty/loyalty.model.js';
import { loyaltyRepository } from '#src/modules/loyalty/loyalty.repository.js';
import { usersRepository } from '#src/modules/users/users.repository.js';

export const WELCOME_POINTS = 25;
const REFERRAL_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O, 1/I

export function generateReferralCode(length = 8) {
  return Array.from({ length }, () => REFERRAL_ALPHABET[randomInt(REFERRAL_ALPHABET.length)]).join(
    '',
  );
}

/**
 * Creates the user's profile and welcome bonus if they do not exist yet. For an existing
 * profile only the verified phone number is recorded.
 *
 * @param {string} uid
 * @param {{ name: string, email?: string, emailVerified: boolean, phone?: string | null,
 *           details?: Record<string, string> }} data  phone: verified E.164 number
 * @returns {Promise<{ created: boolean }>}
 */
export function ensureUserProfile(
  uid,
  { name, email = '', emailVerified, phone = null, details = {} },
) {
  return runTransaction(async (tx) => {
    // Reads first (Firestore transaction rule), then writes.
    const existing = await usersRepository.findById(uid, { tx });
    const points = await loyaltyRepository.getBalance(uid, { tx });

    if (existing) {
      if (phone) {
        await usersRepository.update(
          uid,
          { phoneE164: phone, phoneVerifiedAt: FieldValue.serverTimestamp() },
          { tx },
        );
      }
      return { created: false };
    }

    await usersRepository.create(
      {
        uid,
        name,
        email,
        emailVerified,
        role: 'user',
        ...(phone && {
          mobile: phone.slice(-10),
          phoneE164: phone,
          phoneVerifiedAt: FieldValue.serverTimestamp(),
        }),
        referralCode: generateReferralCode(),
        createdAt: Timestamp.now(),
        ...details,
      },
      { tx },
    );

    if (!points.exists) {
      await loyaltyRepository.setBalance(uid, WELCOME_POINTS, { tx });
      await loyaltyRepository.addHistory(
        { userId: uid, amount: WELCOME_POINTS, type: LOYALTY_TYPE.CREDIT, reason: 'Welcome bonus' },
        { tx },
      );
    }
    return { created: true };
  });
}
