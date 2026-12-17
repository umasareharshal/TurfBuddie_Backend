import { z } from 'zod';

import { fields } from '#src/core/db/fields.js';
import { firstPresent, toStringArray } from '#src/core/db/values.js';
import { squadStatsSchema } from '#src/modules/squad/listing.model.js';

const userReadSchema = z
  .object({
    uid: fields.string(), // missing in about half of the docs; the doc id is the uid
    name: fields.string(),
    fullname: fields.string(), // legacy
    email: fields.string(),
    emailVerified: fields.boolean(),
    role: fields.lower(),
    phoneE164: fields.string(), // verified WhatsApp login number
    mobile: fields.string(),
    phone: fields.string(), // legacy
    phoneNumber: fields.string(), // legacy
    gender: fields.string(),
    dob: fields.string(), // "DD/MM/YYYY"
    area: fields.string(),
    city: fields.string(),
    state: fields.string(),
    pincode: fields.string(),
    referralCode: fields.string(),
    referredBy: fields.string(),
    fcmToken: fields.string(), // single token (some app versions write this, not fcmTokens)
    fcmTokens: fields.stringArray(),
    createdAt: fields.date(),
    updatedAt: fields.date(),
    lastLoginAt: fields.date(),
    squadStats: fields.map(), // Fill My Squad reliability, see modules/squad
  })
  .transform(({ fullname, phone, phoneNumber, fcmToken, fcmTokens, ...user }) => ({
    ...user,
    name: firstPresent(user.name, fullname),
    /** Best available phone number: verified WhatsApp number first, then the legacy fields. */
    phone: firstPresent(user.phoneE164, user.mobile, phone, phoneNumber),
    fcmTokens: [...new Set([...fcmTokens, ...toStringArray([fcmToken])])],
  }));

export function normalizeUser(data) {
  return userReadSchema.parse(data);
}

const optionalText = z.string().trim().optional();

/** Profile fields accepted on create / update. */
export const userWriteSchema = z
  .object({
    uid: z.string().min(1),
    name: z.string().trim().min(1),
    email: z.union([z.email(), z.literal('')]).optional(), // "" for phone-only accounts
    emailVerified: z.boolean().optional(),
    role: z.enum(['user', 'owner']).optional(),
    phoneE164: z
      .string()
      .regex(/^\+\d{10,15}$/)
      .optional(),
    mobile: optionalText,
    gender: z.enum(['Male', 'Female', 'Other']).optional(),
    dob: z
      .string()
      .regex(/^\d{2}\/\d{2}\/\d{4}$/, 'DD/MM/YYYY')
      .optional(),
    area: optionalText,
    city: optionalText,
    state: optionalText,
    pincode: optionalText,
    referralCode: optionalText,
    referredBy: optionalText,
    fcmTokens: z.array(z.string()).optional(),
    phoneVerifiedAt: z.unknown().optional(), // serverTimestamp() when a phone OTP was verified
    createdAt: z.unknown().optional(),
    lastLoginAt: z.unknown().optional(),
    squadStats: squadStatsSchema.optional(),
  })
  .strict();

export const userUpdateSchema = userWriteSchema.omit({ uid: true }).partial().strict();
