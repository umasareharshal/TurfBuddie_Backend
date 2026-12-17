import { Router } from 'express';
import { z } from 'zod';

import { legacyErrors, legacyRoute } from '#src/core/http/legacy.js';
import { appCheck } from '#src/middlewares/app-check.js';
import { requireAuth } from '#src/middlewares/auth.js';
import { validate } from '#src/middlewares/validate.js';

import { referralsService } from './referrals.service.js';

const applyBody = z.object({ referralCode: z.string().trim().min(1).max(40) });

/** Mounted at /api/referrals. */
export const referralRoutes = Router();

referralRoutes.use(legacyErrors, appCheck(), requireAuth());

// GET /api/referrals -> { referralCode, referralsHistory }
referralRoutes.get(
  '/',
  legacyRoute(async (req, res) => {
    res.json(await referralsService.overview(req.auth.uid));
  }, 'Internal Server Error'),
);

// POST /api/referrals { referralCode } -> { message }
referralRoutes.post(
  '/',
  validate({ body: applyBody }, { message: 'Referral code is required' }),
  legacyRoute(async (req, res) => {
    await referralsService.apply(req.auth.uid, req.body.referralCode);
    res.json({ message: 'Referral applied successfully!' });
  }, 'Internal Server Error'),
);
