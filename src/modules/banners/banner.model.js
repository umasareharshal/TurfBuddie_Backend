/**
 * `banners/{id}`: home-screen banners created by admins. A banner links to EITHER an external
 * URL OR one active turf, never both.
 */
import { z } from 'zod';

import { fields } from '#src/core/db/fields.js';

export const BANNER_LINK = Object.freeze({ URL: 'url', TURF: 'turf' });

/** Banner images are 1240 x 512 px (aspect ratio 2.42:1); larger images of the same shape are fine. */
export const BANNER_IMAGE = Object.freeze({
  width: 1240,
  height: 512,
  maxWidth: 3720, // 3x, for sharp images on high-density screens
  ratioTolerance: 0.01, // 1 %
});

const bannerReadSchema = z.object({
  imageUrl: fields.string(),
  imagePath: fields.string(),
  imageWidth: fields.number(),
  imageHeight: fields.number(),
  linkType: fields.lower(),
  url: fields.string(),
  turfId: fields.string(),
  active: fields.boolean(),
  createdBy: fields.string(),
  createdAt: fields.date(),
});

export const normalizeBanner = (data) => bannerReadSchema.parse(data);

export const bannerWriteSchema = z
  .object({
    imageUrl: z.url(),
    imagePath: z.string().min(1),
    imageWidth: z.number().int().positive(),
    imageHeight: z.number().int().positive(),
    linkType: z.enum(Object.values(BANNER_LINK)),
    url: z.url().nullable(),
    turfId: z.string().min(1).nullable(),
    active: z.boolean(),
    createdBy: z.string().min(1),
  })
  .strict()
  .refine((b) => (b.linkType === BANNER_LINK.URL ? b.url && !b.turfId : b.turfId && !b.url), {
    message: 'A banner links to either a url or a turf',
  });
