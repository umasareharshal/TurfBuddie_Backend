import { z } from 'zod';

import { fields } from '#src/core/db/fields.js';
import { toArray } from '#src/core/db/values.js';

/** GeoPoint or { lat, lng } -> { lat, lng } */
const location = () =>
  fields.custom((v) => {
    if (v && typeof v.latitude === 'number') return { lat: v.latitude, lng: v.longitude };
    if (v && typeof v.lat === 'number' && typeof v.lng === 'number')
      return { lat: v.lat, lng: v.lng };
    return null;
  });

const turfReadSchema = z.object({
  name: fields.string(),
  address: fields.string(),
  city: fields.string(),
  price: fields.number(), // a string ("600") in one old doc
  rating: fields.number(),
  imageurl: fields.string(),
  active: fields.boolean(),
  isTopTurf: fields.boolean(),
  availability: fields.string(),
  ownerId: fields.string(),
  sport: fields.stringArray(),
  formats: fields.stringArray(),
  amenities: fields.stringArray(),
  coordinates: fields.string(),
  location: location(),
  createdAt: fields.date(),
  updatedAt: fields.date(),
  // Not exposed: `timeSlots` (use bookingsRepository) and `hellotickApiKey` (a secret).
});

export function normalizeTurf(data) {
  return { ...turfReadSchema.parse(data), bookingCount: toArray(data.timeSlots).length };
}

/** Fields accepted when creating or updating a turf. Bookings are never written through here. */
export const turfWriteSchema = z
  .object({
    name: z.string().trim().min(1),
    address: z.string().trim().min(1),
    city: z.string().trim().min(1).nullable().optional(), // the admin form stores null when empty
    price: z.number().positive(),
    rating: z.number().min(0).max(5).optional(),
    imageurl: z.union([z.url(), z.literal('')]).optional(), // "" = no image
    active: z.boolean().optional(),
    isTopTurf: z.boolean().optional(),
    availability: z.string().optional(),
    ownerId: z.string().min(1).optional(),
    sport: z.array(z.string()).optional(),
    formats: z.array(z.string()).optional(),
    amenities: z.array(z.string()).optional(),
    coordinates: z.string().optional(),
    location: z.unknown().optional(), // GeoPoint
  })
  .strict();

export const turfUpdateSchema = turfWriteSchema.partial().strict();
