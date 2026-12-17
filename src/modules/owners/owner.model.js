import { z } from 'zod';

import { fields } from '#src/core/db/fields.js';
import { firstPresent, toStringArray } from '#src/core/db/values.js';

const ownerReadSchema = z
  .object({
    uid: fields.string(),
    name: fields.string(),
    email: fields.string(),
    emailVerified: fields.boolean(),
    role: fields.lower(),
    phone: fields.string(),
    phoneNumber: fields.string(), // legacy
    turfID: fields.string(), // legacy single turf link
    turfs: fields.stringArray(), // legacy list of turf ids
    gender: fields.string(),
    dob: fields.string(),
    createdAt: fields.date(),
    // Never read: `password`, `confirmPassword` (stored by an old signup form, must be removed).
  })
  .transform(({ phoneNumber, turfID, turfs, ...owner }) => ({
    ...owner,
    phone: firstPresent(owner.phone, phoneNumber),
    /** Turf ids linked on the owner doc (legacy). The current link is `Turfs.ownerId`. */
    legacyTurfIds: [...new Set([...turfs, ...toStringArray([turfID])])],
  }));

export function normalizeOwner(data) {
  return ownerReadSchema.parse(data);
}

export const ownerWriteSchema = z
  .object({
    uid: z.string().min(1),
    name: z.string().trim().min(1),
    email: z.email().transform((e) => e.toLowerCase()),
    emailVerified: z.boolean().optional(),
    role: z.literal('owner').optional(),
    phone: z.string().trim().optional(),
    mobile: z.string().trim().max(200).optional(),
    area: z.string().trim().max(200).optional(),
    city: z.string().trim().max(200).optional(),
    state: z.string().trim().max(200).optional(),
    pincode: z.string().trim().max(200).optional(),
    gender: z.string().optional(),
    dob: z.string().optional(),
    createdBy: z.enum(['admin', 'self']).optional(),
    createdAt: z.unknown().optional(),
  })
  .strict(); // rejects password / confirmPassword and any other unexpected field

export const ownerUpdateSchema = ownerWriteSchema.omit({ uid: true }).partial().strict();
