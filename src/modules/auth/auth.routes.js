import { Router } from 'express';

import { legacyErrors, legacyRoute } from '#src/core/http/legacy.js';
import { appCheck } from '#src/middlewares/app-check.js';
import { requireAuth } from '#src/middlewares/auth.js';
import { ipRateLimit } from '#src/middlewares/rate-limit.js';
import { validate } from '#src/middlewares/validate.js';

import { authController } from './auth.controller.js';
import { createProfileBody } from './auth.schema.js';

const FIFTEEN_MINUTES = 15 * 60 * 1000;

/**
 * Mounted at /api/auth. Bearer tokens only: there are no session endpoints.
 *   POST /whatsapp/send-otp, /whatsapp/verify-otp   WhatsApp OTP login (errors: { error })
 *   GET  /me                                         caller's role and profile
 *   POST /profile                                    create profile after phone (SMS) login
 */
export const authRoutes = Router();

authRoutes.use(appCheck());

const whatsapp = Router();
whatsapp.use(legacyErrors); // error shape from the WhatsApp OTP spec: { "error": "..." }

whatsapp.post(
  '/send-otp',
  ipRateLimit({ windowMs: FIFTEEN_MINUTES, limit: 10 }),
  legacyRoute(authController.sendOtp, 'Failed to send OTP.'),
);

whatsapp.post(
  '/verify-otp',
  ipRateLimit({ windowMs: FIFTEEN_MINUTES, limit: 30 }),
  legacyRoute(authController.verifyOtp, 'Failed to verify OTP.'),
);

authRoutes.use('/whatsapp', whatsapp);

authRoutes.get('/me', requireAuth(), authController.me);

authRoutes.post(
  '/profile',
  requireAuth(),
  validate({ body: createProfileBody }, { message: 'Invalid profile data' }),
  authController.createProfile,
);
