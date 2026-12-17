import { z } from 'zod';

import { toSlotDate } from '#src/modules/bookings/booking-date.js';

export const turfIdParams = z.object({ turfId: z.string().trim().min(1) });

/** `date`: "YYYY-MM-DD" or an ISO date-time. */
export const bookingDate = z
  .string()
  .trim()
  .min(1)
  .refine((value) => toSlotDate(value) !== null, 'must be a date like 2026-05-23');

export const turfBookingsQuery = z.object({ date: bookingDate });

/** A multipart field sent once (string) or several times (array) -> non-empty strings. */
const list = () =>
  z.preprocess(
    (v) => (v === undefined ? [] : Array.isArray(v) ? v : [v]),
    z.array(z.string()).transform((items) => items.map((s) => s.trim()).filter(Boolean)),
  );

const optionalString = () =>
  z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
    z.string().trim().optional(),
  );

/**
 * Multipart form of the admin "Add / edit turf" dialog (POST /api/turfs, PUT /api/turfs/:id).
 * Same fields and defaults as the old routes.
 */
export const turfFormBody = z.object({
  name: z.string().trim().min(1, 'Name is required'),
  address: z.string().trim().min(1, 'Address is required'),
  city: optionalString(),
  coordinates: z.string().trim().optional().default(''),
  price: z.coerce
    .number({ error: 'Price must be a positive number' })
    .positive('Price must be a positive number'),
  ownerId: optionalString(),
  sport: list(),
  formats: list(),
  amenities: list(),
  availability: optionalString().transform((v) => v ?? 'Open Now'),
  active: z
    .string()
    .optional()
    .transform((v) => v !== 'false'),
  rating: z.preprocess(
    (v) => (v === undefined || v === '' ? 0 : v),
    z.coerce.number().min(0).max(5, 'Rating must be between 0 and 5'),
  ),
});
