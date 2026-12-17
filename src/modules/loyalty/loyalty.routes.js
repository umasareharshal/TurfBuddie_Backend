import { Router } from 'express';
import { z } from 'zod';

import { legacyErrors, legacyRoute } from '#src/core/http/legacy.js';
import { appCheck } from '#src/middlewares/app-check.js';
import { requireAuth } from '#src/middlewares/auth.js';
import { validate } from '#src/middlewares/validate.js';

import { loyaltyService } from './loyalty.service.js';

const positiveNumber = z.number().positive();

/** `slots` is still accepted for compatibility, but points are counted from the bookings. */
const addBody = z.object({ slots: positiveNumber, paymentId: z.string().trim().min(1) });
const redeemBody = z.object({ pointsToRedeem: z.number().int().positive() });

/** Mounted at /api/loyalty. The caller's own points (Bearer token). */
export const loyaltyRoutes = Router();

loyaltyRoutes.use(legacyErrors, appCheck(), requireAuth());

loyaltyRoutes.get(
  '/points',
  legacyRoute(async (req, res) => {
    // `available` (new) = balance minus points reserved by checkouts being paid.
    res.json(await loyaltyService.summary(req.auth.uid));
  }, 'An internal server error occurred.'),
);

loyaltyRoutes.get(
  '/history',
  legacyRoute(async (req, res) => {
    res.json(await loyaltyService.history(req.auth.uid));
  }, 'An internal server error occurred.'),
);

loyaltyRoutes.post(
  '/add',
  validate(
    { body: addBody },
    { message: 'Invalid request: send slots (number) and paymentId of the booking.' },
  ),
  legacyRoute(async (req, res) => {
    const pointsAdded = await loyaltyService.creditBooking(req.auth.uid, req.body.paymentId);
    res.json({ status: 'success', pointsAdded });
  }, 'An internal server error occurred.'),
);

loyaltyRoutes.post(
  '/redeem',
  validate({ body: redeemBody }, { message: 'Invalid number of points to redeem.' }),
  legacyRoute(async (req, res) => {
    const pointsRedeemed = await loyaltyService.redeem(req.auth.uid, req.body.pointsToRedeem);
    res.json({ status: 'success', pointsRedeemed });
  }, 'An internal server error occurred.'),
);
