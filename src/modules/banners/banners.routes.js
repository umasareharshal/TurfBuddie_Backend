import { Router } from 'express';
import { z } from 'zod';

import { sendCreated, sendSuccess } from '#src/core/http/api-response.js';
import { appCheck } from '#src/middlewares/app-check.js';
import { requireAdmin } from '#src/middlewares/auth.js';
import { imageUpload } from '#src/middlewares/upload.js';
import { validate } from '#src/middlewares/validate.js';

import { bannersService } from './banners.service.js';

const blankToUndefined = (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v);

/** Multipart text fields of POST /api/admin/banners: exactly one of url / turfId. */
const createBannerBody = z
  .object({
    url: z.preprocess(
      blankToUndefined,
      z
        .url({ protocol: /^https?$/, error: 'url must be a valid http(s) link' })
        .max(2000)
        .optional(),
    ),
    turfId: z.preprocess(blankToUndefined, z.string().trim().min(1).max(128).optional()),
  })
  .refine((b) => Boolean(b.url) !== Boolean(b.turfId), {
    message: 'Send either url or turfId (exactly one of them).',
  });

/** Mounted at /api/admin/banners (admin only). */
export const bannerAdminRoutes = Router();

bannerAdminRoutes.use(appCheck(), requireAdmin());

// POST /api/admin/banners  multipart: image (1240 x 512) + url OR turfId
bannerAdminRoutes.post(
  '/',
  imageUpload('image'),
  validate({ body: createBannerBody }, { firstIssueMessage: true }),
  async (req, res) => {
    const banner = await bannersService.create(
      { file: req.file, url: req.body.url, turfId: req.body.turfId, adminUid: req.auth.uid },
      req.log,
    );
    sendCreated(res, { banner });
  },
);

/** Mounted at /api/banners (public: shown on the home screen, also before login). */
export const bannerRoutes = Router();

bannerRoutes.use(appCheck());

// GET /api/banners -> { success, data: { banners: [{ id, imageUrl, linkType, url, turfId, turfName }] } }
bannerRoutes.get('/', async (_req, res) => {
  sendSuccess(res, { banners: await bannersService.listActive() });
});
