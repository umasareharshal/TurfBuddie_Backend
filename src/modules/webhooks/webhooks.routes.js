import { Router } from 'express';
import { z } from 'zod';

import { config } from '#src/config/index.js';
import { legacyErrors, legacyRoute } from '#src/core/http/legacy.js';
import { bookingDate } from '#src/modules/turfs/turfs.schema.js';
import { validate } from '#src/middlewares/validate.js';
import { verifyWebhookSignature } from '#src/middlewares/webhook-signature.js';

import { webhooksService } from './webhooks.service.js';

const bookingsBody = z.object({ turfId: z.string().trim().min(1), date: bookingDate });
const blockSlotBody = bookingsBody.extend({ timeSlot: z.string().trim().min(1) });

/**
 * Mounted at /api/webhook. Called by external systems (servers), so no App Check.
 */
export const webhookRoutes = Router();

webhookRoutes.use(legacyErrors);

// POST /api/webhook/bookings  { turfId, date } -> { bookedSlots }
// Public in the old app; it returns only slot labels, no customer data.
webhookRoutes.post(
  '/bookings',
  validate({ body: bookingsBody }, { message: 'Missing turfId or date parameter' }),
  legacyRoute(async (req, res) => {
    res.json({ bookedSlots: await webhooksService.bookedSlots(req.body.turfId, req.body.date) });
  }, 'Failed to fetch bookings due to a server error.'),
);

// POST /api/webhook/block-slot  { turfId, date, timeSlot }, signed with WEBHOOK_SECRET
webhookRoutes.post(
  '/block-slot',
  ...verifyWebhookSignature({
    header: 'x-turfbuddie-signature',
    secret: () => config.webhooks.secret,
  }),
  validate({ body: blockSlotBody }, { message: 'Missing turfId or date or timeSlot parameter' }),
  legacyRoute(async (req, res) => {
    await webhooksService.blockSlot(req.body);
    res.json({ success: true });
  }, 'Internal Server Error'),
);
