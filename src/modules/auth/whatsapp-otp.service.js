/**
 * WhatsApp OTP login (see docs: whatsapp-otp-login-use-cases.md, cases S1-S7 and V1-V14).
 *
 *   send-otp:   phone -> 6-digit code on WhatsApp (5 min, 60 s cooldown, 5 sends/hour)
 *   verify-otp: phone + code -> Firebase custom token; the app calls signInWithCustomToken
 *               and then sends the Firebase ID token as Bearer like every other login.
 */
import { runTransaction } from '#src/core/db/transaction.js';
import {
  AppError,
  BadGatewayError,
  BadRequestError,
  ConflictError,
  ForbiddenError,
  TooManyRequestsError,
} from '#src/core/errors/index.js';
import { logger } from '#src/core/logger.js';
import { ownersRepository } from '#src/modules/owners/owners.repository.js';
import { maskPhone } from '#src/modules/users/phone.js';
import { ACCOUNT_STATUS } from '#src/modules/users/user.model.js';
import { usersRepository } from '#src/modules/users/users.repository.js';

import { authAccounts, isFirebaseAuthError } from './auth-accounts.js';
import {
  OTP_MAX_ATTEMPTS,
  OTP_MAX_SENDS_PER_HOUR,
  OTP_RESEND_COOLDOWN_MS,
  OTP_SEND_WINDOW_MS,
  OTP_TTL_MS,
  generateOtp,
  hashOtp,
  hashesMatch,
} from './otp.js';
import { assertDeliveryConfigured, deliverOtp } from './otp-delivery.js';
import { otpRepository } from './otp.repository.js';
import { ensureUserProfile } from './profile.service.js';

const DEFAULT_NAME = 'Player';

export const OTP_MESSAGES = Object.freeze({
  missing: 'No code was requested for this number. Request a new one.',
  expired: 'This code has expired. Request a new one.',
  wrong: 'Incorrect code. Please try again.',
  locked: 'Too many wrong attempts. Request a new code.',
});

/** Checks the code and, when it is right, deletes it (single use). One transaction. */
function checkCode(phone, code, now = Date.now()) {
  return runTransaction(async (tx) => {
    const record = await otpRepository.find(phone, { tx });
    if (!record) return 'missing';
    if (now > record.expiresAt) {
      await otpRepository.delete(phone, { tx });
      return 'expired';
    }
    if (record.attempts >= OTP_MAX_ATTEMPTS) {
      await otpRepository.delete(phone, { tx });
      return 'locked';
    }
    if (!hashesMatch(record.codeHash, hashOtp(phone, code))) {
      const attempts = record.attempts + 1;
      if (attempts >= OTP_MAX_ATTEMPTS) {
        await otpRepository.delete(phone, { tx });
        return 'locked';
      }
      await otpRepository.setAttempts(phone, attempts, { tx });
      return 'wrong';
    }
    await otpRepository.delete(phone, { tx });
    return 'ok';
  });
}

export const DEACTIVATED_MESSAGE = 'This account has been deactivated. Contact support for help.';

/** The player profile using this number, or null. Two profiles -> 409 (V7). */
async function findExistingUser(phone) {
  const users = await usersRepository.listByPhone(phone);
  // A deactivated profile still owns its number: no new account is made for it.
  if (users.some((u) => u.accountStatus === ACCOUNT_STATUS.DEACTIVATED)) {
    throw new ForbiddenError(DEACTIVATED_MESSAGE);
  }
  if (users.length > 1) {
    throw new ConflictError(
      'More than one account uses this number. Please log in with your email.',
    );
  }
  return users[0] ?? null;
}

/**
 * Deactivated accounts get no token (Firebase would refuse it anyway); owners, admins and
 * coaches keep logging in with email (V5, V6); unverified emails first (V4).
 * (Owner numbers are refused before this, in resolveAccount.)
 */
async function assertPhoneLoginAllowed(uid, account) {
  if (account?.disabled) throw new ForbiddenError(DEACTIVATED_MESSAGE);
  if (await ownersRepository.findById(uid)) {
    throw new ForbiddenError('Owner accounts must log in with email.');
  }
  if (account?.customClaims?.admin === true) {
    throw new ForbiddenError('Admin accounts must log in with email.');
  }
  if (account?.customClaims?.role === 'coach') {
    throw new ForbiddenError('Coach accounts must log in with email.');
  }
  if (account?.email && !account.emailVerified) {
    throw new ForbiddenError('Please verify your email first (check your inbox), then log in.');
  }
}

/**
 * Makes the Firebase account match the verified phone: phone linked (so Firebase SMS login
 * resolves to the same uid), and phone-only accounts marked verified (the apps treat
 * `emailVerified` as "fully signed in").
 */
async function syncAccount(uid, phone, account, name) {
  try {
    let current = account;
    if (!current) {
      await authAccounts.create({ uid, phoneNumber: phone, displayName: name });
      current = await authAccounts.findByUid(uid);
    }
    const updates = {};
    if (current.phoneNumber !== phone) updates.phoneNumber = phone;
    if (!current.email && !current.emailVerified) updates.emailVerified = true;
    if (Object.keys(updates).length) await authAccounts.update(uid, updates);
  } catch (err) {
    if (isFirebaseAuthError(err, 'auth/phone-number-already-exists')) {
      throw new ConflictError(
        'This number is linked to another account. Please log in with your email.',
      );
    }
    throw err;
  }
}

/** Finds or creates the account for a verified phone. @returns {{ uid, isNewUser }} */
async function resolveAccount(phone, name) {
  // Refuse owner numbers before any account is created.
  if (await ownersRepository.findByPhone(phone)) {
    throw new ForbiddenError('Owner accounts must log in with email.');
  }

  // 1. A player profile already uses this number (V2, V3).
  const existing = await findExistingUser(phone);
  let uid = existing?.id ?? null;
  let account;

  if (uid) {
    account = await authAccounts.findByUid(uid);
  } else {
    // 2. No profile, but a Firebase account owns this number, e.g. from SMS login (V9).
    account = await authAccounts.findByPhone(phone);
    uid = account?.uid ?? null;
  }

  // 3. Brand-new number: phone-only account (V1).
  if (!uid) {
    account = await authAccounts.create({ phoneNumber: phone, displayName: name });
    uid = account.uid;
  }

  await assertPhoneLoginAllowed(uid, account);
  await syncAccount(uid, phone, account, name);
  const { created } = await ensureUserProfile(uid, {
    name,
    email: '',
    emailVerified: true,
    phone,
  });
  return { uid, isNewUser: created };
}

export const whatsappOtpService = {
  /**
   * Stores a new code (rate limited per number) and sends it. When delivery fails, the
   * previous state is restored so the failed send does not count against the limits.
   * @returns {Promise<{ expiresInSeconds: number, resendAfterSeconds: number }>}
   */
  async sendCode(phone, now = Date.now()) {
    assertDeliveryConfigured();
    const code = generateOtp();

    const previous = await runTransaction(async (tx) => {
      const prev = await otpRepository.find(phone, { tx });
      let windowStart = prev?.sendWindowStart ?? now;
      let sendCount = prev?.sendCount ?? 0;
      if (now - windowStart >= OTP_SEND_WINDOW_MS) {
        windowStart = now;
        sendCount = 0;
      }
      if (prev && now - prev.lastSentAt < OTP_RESEND_COOLDOWN_MS) {
        throw new TooManyRequestsError(
          undefined,
          Math.ceil((OTP_RESEND_COOLDOWN_MS - (now - prev.lastSentAt)) / 1000),
        );
      }
      if (sendCount >= OTP_MAX_SENDS_PER_HOUR) {
        throw new TooManyRequestsError(
          undefined,
          Math.ceil((windowStart + OTP_SEND_WINDOW_MS - now) / 1000),
        );
      }
      await otpRepository.save(
        phone,
        {
          codeHash: hashOtp(phone, code),
          expiresAt: now + OTP_TTL_MS,
          attempts: 0,
          lastSentAt: now,
          sendWindowStart: windowStart,
          sendCount: sendCount + 1,
        },
        { tx },
      );
      return prev;
    });

    try {
      await deliverOtp(phone, code);
    } catch (err) {
      logger.error({ err, phone: maskPhone(phone) }, 'WhatsApp OTP delivery failed');
      if (previous) await otpRepository.save(phone, previous);
      else await otpRepository.delete(phone);
      if (err instanceof AppError) throw err;
      throw new BadGatewayError('Could not send the WhatsApp message. Please try again.');
    }

    return {
      expiresInSeconds: OTP_TTL_MS / 1000,
      resendAfterSeconds: OTP_RESEND_COOLDOWN_MS / 1000,
    };
  },

  /**
   * Verifies the code and returns a custom token for the account of this number.
   * @param {string} phone  E.164
   * @param {string} code   6 digits
   * @param {string} [name] used only when a new account is created
   * @returns {Promise<{ customToken: string, isNewUser: boolean, uid: string }>}
   */
  async verifyCode(phone, code, name) {
    const result = await checkCode(phone, code);
    if (result !== 'ok') throw new BadRequestError(OTP_MESSAGES[result]);

    const { uid, isNewUser } = await resolveAccount(phone, name || DEFAULT_NAME);
    const customToken = await authAccounts.createCustomToken(uid);
    return { customToken, isNewUser, uid };
  },
};
