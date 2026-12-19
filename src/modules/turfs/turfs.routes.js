import { Router } from 'express';

import { legacyErrors, legacyRoute } from '#src/core/http/legacy.js';
import { appCheck } from '#src/middlewares/app-check.js';
import { requireAdmin } from '#src/middlewares/auth.js';
import { imageUpload } from '#src/middlewares/upload.js';
import { validate } from '#src/middlewares/validate.js';

import { turfsController } from './turfs.controller.js';
import { turfBookingsQuery, turfFormBody, turfIdParams } from './turfs.schema.js';

/** Mounted at /api/turfs. Same URLs and responses as the Next.js routes. */
export const turfRoutes = Router();

turfRoutes.use(legacyErrors, appCheck());

// Full turf documents include every booking with customer details: admin only.
turfRoutes.get('/', requireAdmin(), legacyRoute(turfsController.list, 'Failed to fetch turfs'));

turfRoutes.get('/browse', legacyRoute(turfsController.browse, 'Failed to fetch turfs'));

turfRoutes.get('/popular', legacyRoute(turfsController.popular, 'Failed to fetch popular turfs'));

turfRoutes.get(
  '/:turfId/bookings',
  validate(
    { params: turfIdParams, query: turfBookingsQuery },
    { message: 'Missing turfId or date parameter' },
  ),
  legacyRoute(turfsController.bookingsOnDate, 'Failed to fetch bookings due to a server error.'),
);

// Public turf details (the turf details page): listing fields and location, no bookings.
turfRoutes.get(
  '/:turfId/public',
  validate({ params: turfIdParams }),
  legacyRoute(turfsController.getPublic, 'Failed to fetch turf details'),
);

turfRoutes.get(
  '/:turfId',
  requireAdmin(),
  validate({ params: turfIdParams }),
  legacyRoute(turfsController.getById, 'Failed to fetch turf details'),
);

// Admin turf form: multipart/form-data with an optional `image` (JPEG/PNG/WebP, <= 5 MB).
turfRoutes.post(
  '/',
  requireAdmin(),
  imageUpload('image'),
  validate({ body: turfFormBody }, { message: 'Invalid turf data', firstIssueMessage: true }),
  legacyRoute(turfsController.create, 'Failed to create turf'),
);

turfRoutes.put(
  '/:turfId',
  requireAdmin(),
  imageUpload('image'),
  validate(
    { params: turfIdParams, body: turfFormBody },
    { message: 'Invalid turf data', firstIssueMessage: true },
  ),
  legacyRoute(turfsController.update, 'Failed to update turf'),
);
