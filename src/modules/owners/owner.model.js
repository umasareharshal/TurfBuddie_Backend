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
    // Profile fields written by the admin "Add owner" form and the owner's own profile edit.
    mobile: fields.string(),
    area: fields.string(),
    city: fields.string(),
    state: fields.string(),
    pincode: fields.string(),
    photoUrl: fields.string(),
    photoPath: fields.string(),
    createdBy: fields.string(),
    createdAt: fields.date(),
    updatedAt: fields.date(),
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
    // null: cleared by the owner (PATCH /api/partners/me/profile)
    area: z.string().trim().max(200).nullable().optional(),
    city: z.string().trim().max(200).nullable().optional(),
    state: z.string().trim().max(200).nullable().optional(),
    pincode: z.string().trim().max(200).nullable().optional(),
    gender: z.string().nullable().optional(),
    dob: z.string().nullable().optional(),
    photoUrl: z
      .union([z.url(), z.literal('')])
      .nullable()
      .optional(),
    photoPath: z.string().max(500).nullable().optional(),
    createdBy: z.enum(['admin', 'self']).optional(),
    createdAt: z.unknown().optional(),
    updatedAt: z.unknown().optional(), // server timestamp
  })
  .strict(); // rejects password / confirmPassword and any other unexpected field

export const ownerUpdateSchema = ownerWriteSchema.omit({ uid: true }).partial().strict();
