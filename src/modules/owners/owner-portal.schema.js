/**
 * Turf owner's own profile and turfs (Partner App, /api/partners/me/... and /api/owners/me/...).
 */
import { z } from 'zod';

import { DATE_RE } from '#src/modules/coaching/trial-time.js';
import { toIndianMobileE164 } from '#src/modules/users/phone.js';

const id = (label) =>
  z
    .string({ error: `${label} is required` })
    .trim()
    .min(1)
    .max(128);

/** "" or null clears an optional text field (stored as null). */
const clearable = (max, label) =>
  z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? null : v),
    z.string().trim().max(max, `${label} must be at most ${max} characters`).nullable().optional(),
  );

const hasField = (o) => Object.values(o).some((v) => v !== undefined);

export const ownerTurfParams = z.object({ turfId: id('turfId') });

/**
 * PATCH /me/profile. Email is the owner's login and is not changed here (ask an admin);
 * unknown fields (email, role, password, uid...) are refused.
 */
export const ownerProfileBody = z
  .object({
    name: z
      .string({ error: 'Name must be text' })
      .trim()
      .min(2, 'Name must be at least 2 characters')
      .max(100)
      .optional(),
    mobile: z
      .string()
      .trim()
      .refine((v) => toIndianMobileE164(v) !== null, 'Enter a valid 10-digit Indian mobile number')
      .transform((v) => toIndianMobileE164(v).slice(-10))
      .optional(),
    area: clearable(200, 'Area'),
    city: clearable(200, 'City'),
    state: clearable(200, 'State'),
    pincode: z.preprocess(
      (v) => (typeof v === 'string' && v.trim() === '' ? null : v),
      z
        .string()
        .trim()
        .regex(/^\d{6}$/, 'Pincode must be 6 digits')
        .nullable()
        .optional(),
    ),
    gender: z.enum(['male', 'female', 'other', 'prefer_not_to_say']).nullable().optional(),
    dob: z
      .string()
      .trim()
      .regex(DATE_RE, 'dob must be YYYY-MM-DD')
      .refine((v) => v <= new Date().toISOString().slice(0, 10), 'dob cannot be in the future')
      .nullable()
      .optional(),
  })
  .strict()
  .refine(hasField, 'Send at least one field to change');

const textList = (max, label) =>
  z
    .array(z.string().trim().min(1).max(60), { error: `${label} must be a list of text` })
    .max(max, `At most ${max} ${label.toLowerCase()}`)
    .transform((items) => [...new Set(items)]);

const httpsUrl = z
  .url({ protocol: /^https$/, error: 'Must be an https URL' })
  .max(2048, 'URL is too long');

/**
 * PATCH /me/turfs/:turfId. Changes apply to new bookings only: existing bookings keep the hour,
 * price and details they were booked with. The owner cannot change the owner, rating, "top
 * turf" flag or the partner API key (admin only).
 */
export const ownerTurfBody = z
  .object({
    name: z.string().trim().min(1, 'Name is required').max(120).optional(),
    address: z.string().trim().min(1, 'Address is required').max(300).optional(),
    city: clearable(100, 'City'),
    coordinates: z.string().trim().max(100).optional(),
    description: clearable(2000, 'Description'),
    price: z.coerce
      .number({ error: 'Price must be a positive number' })
      .positive('Price must be a positive number')
      .max(100_000, 'Price is too high')
      .optional(),
    availability: z.string().trim().min(1).max(60).optional(),
    active: z.boolean({ error: 'active must be true or false' }).optional(),
    sport: textList(20, 'Sports').optional(),
    formats: textList(20, 'Formats').optional(),
    amenities: textList(40, 'Amenities').optional(),
    openHour: z.number().int().min(0).max(23).nullable().optional(),
    closeHour: z.number().int().min(1).max(24).nullable().optional(),
    imageurl: z.union([httpsUrl, z.literal('')]).optional(),
    images: z.array(httpsUrl).max(10, 'At most 10 gallery images').optional(),
  })
  .strict()
  .refine(hasField, 'Send at least one field to change')
  .refine(
    (b) =>
      !Number.isInteger(b.openHour) || !Number.isInteger(b.closeHour) || b.closeHour > b.openHour,
    { message: 'closeHour must be after openHour', path: ['closeHour'] },
  )
  .refine(
    (b) =>
      (b.openHour === null) === (b.closeHour === null) ||
      b.openHour === undefined ||
      b.closeHour === undefined,
    {
      message: 'Clear openHour and closeHour together',
      path: ['openHour'],
    },
  );
