import { Router } from 'express';

import { sendCreated, sendSuccess } from '#src/core/http/api-response.js';
import { IMAGE_TYPES, fileUploads } from '#src/middlewares/upload.js';
import { validate } from '#src/middlewares/validate.js';

import { ownerProfileBody, ownerTurfBody, ownerTurfParams } from './owner-portal.schema.js';
import { ownerProfileService } from './owner-profile.service.js';
import { ownerTurfsService } from './owner-turfs.service.js';

const firstIssue = { firstIssueMessage: true };
const photoFile = fileUploads({ photo: { types: IMAGE_TYPES, label: 'Photo' } });
const imageFile = fileUploads({ image: { types: IMAGE_TYPES, label: 'Image' } });

/**
 * The owner's own profile and turf details. Added to the Partner routes, which already require
 * an owner (or admin) token: /api/partners/me/... and /api/owners/me/...
 *
 *   GET   /me/profile                    the owner's profile and turf count
 *   PATCH /me/profile                    { name?, mobile?, area?, city?, state?, pincode?, gender?, dob? }
 *   PUT   /me/profile/photo              multipart `photo`
 *   GET   /me/turfs/:turfId              one turf: listing fields, hours, today's / upcoming bookings
 *   PATCH /me/turfs/:turfId              listing fields, price, hours, amenities, active, images
 *   PUT   /me/turfs/:turfId/image        multipart `image`: the cover image
 *   POST  /me/turfs/:turfId/images       multipart `image`: adds a gallery image (max 10)
 *
 * GET /me/turfs (the list) is in turf-bookings.routes.js.
 */
export const partnerOwnerRoutes = Router();

partnerOwnerRoutes.get('/me/profile', async (req, res) => {
  sendSuccess(res, await ownerProfileService.get(req.auth));
});

partnerOwnerRoutes.patch(
  '/me/profile',
  validate({ body: ownerProfileBody }, firstIssue),
  async (req, res) => {
    const result = await ownerProfileService.update(req.auth, req.body, req.log);
    req.log.info({ fields: result.updated }, 'Owner profile updated');
    sendSuccess(res, result);
  },
);

partnerOwnerRoutes.put('/me/profile/photo', photoFile, async (req, res) => {
  sendSuccess(res, await ownerProfileService.replacePhoto(req.auth, req.files.photo, req.log));
});

partnerOwnerRoutes.get(
  '/me/turfs/:turfId',
  validate({ params: ownerTurfParams }),
  async (req, res) => {
    sendSuccess(res, await ownerTurfsService.get(req.auth, req.params.turfId));
  },
);

partnerOwnerRoutes.patch(
  '/me/turfs/:turfId',
  validate({ params: ownerTurfParams, body: ownerTurfBody }, firstIssue),
  async (req, res) => {
    const result = await ownerTurfsService.update(req.auth, req.params.turfId, req.body, req.log);
    req.log.info({ turfId: req.params.turfId, fields: result.changed }, 'Turf updated by owner');
    sendSuccess(res, result);
  },
);

partnerOwnerRoutes.put(
  '/me/turfs/:turfId/image',
  validate({ params: ownerTurfParams }),
  imageFile,
  async (req, res) => {
    sendSuccess(
      res,
      await ownerTurfsService.uploadImage(
        req.auth,
        req.params.turfId,
        req.files.image,
        {},
        req.log,
      ),
    );
  },
);

partnerOwnerRoutes.post(
  '/me/turfs/:turfId/images',
  validate({ params: ownerTurfParams }),
  imageFile,
  async (req, res) => {
    const result = await ownerTurfsService.uploadImage(
      req.auth,
      req.params.turfId,
      req.files.image,
      { gallery: true },
      req.log,
    );
    sendCreated(res, result);
  },
);
