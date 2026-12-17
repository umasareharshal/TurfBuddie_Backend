import { Router } from 'express';

import { sendSuccess } from '#src/core/http/api-response.js';
import { appCheck } from '#src/middlewares/app-check.js';
import { requireAuth } from '#src/middlewares/auth.js';

import { myBookingsService } from './my-bookings.service.js';

/** Mounted at /api/bookings. */
export const bookingRoutes = Router();

bookingRoutes.use(appCheck());

// GET /api/bookings/me: the caller's turf bookings, { upcoming, past, total }
bookingRoutes.get('/me', requireAuth(), async (req, res) => {
  sendSuccess(res, await myBookingsService.list(req.auth.uid));
});
