/**
 * WhatsApp login codes. Same rules and storage format as the Next.js routes, so both can run
 * against the same `whatsappOtps` collection during the migration:
 *   doc id   = sha256(phone)                (no phone number in ids)
 *   codeHash = HMAC-SHA256(OTP_HMAC_SECRET, "<phone>|<code>")   (the code itself is never stored)
 */
import { createHash, createHmac, randomInt, timingSafeEqual } from 'node:crypto';

import { config } from '#src/config/index.js';
import { AppError } from '#src/core/errors/index.js';

export const OTP_LENGTH = 6;
export const OTP_TTL_MS = 5 * 60 * 1000; // code valid for 5 minutes
export const OTP_MAX_ATTEMPTS = 5; // wrong guesses before the code is deleted
export const OTP_RESEND_COOLDOWN_MS = 60 * 1000; // min gap between sends to one number
export const OTP_MAX_SENDS_PER_HOUR = 5;
export const OTP_SEND_WINDOW_MS = 60 * 60 * 1000;

export const otpDocId = (phone) => createHash('sha256').update(phone).digest('hex');

export const generateOtp = () => String(randomInt(10 ** (OTP_LENGTH - 1), 10 ** OTP_LENGTH));

function secret() {
  const value = config.otp.hmacSecret;
  if (!value) throw new AppError('OTP_HMAC_SECRET is not set', 500, 'CONFIG_ERROR');
  return value;
}

/** HMAC of the code bound to the phone, so a hash cannot be reused for another number. */
export const hashOtp = (phone, code) =>
  createHmac('sha256', secret()).update(`${phone}|${code}`).digest('hex');

/** Constant-time comparison of two hex digests. */
export function hashesMatch(a, b) {
  const left = Buffer.from(String(a), 'hex');
  const right = Buffer.from(String(b), 'hex');
  return left.length === right.length && left.length > 0 && timingSafeEqual(left, right);
}
