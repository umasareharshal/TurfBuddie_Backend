import { Router } from 'express';

import { accountDeletionAdminRoutes, accountRoutes } from '#src/modules/account/account.routes.js';
import { adminRoutes } from '#src/modules/admin/admin.routes.js';
import { authRoutes } from '#src/modules/auth/auth.routes.js';
import { bannerAdminRoutes, bannerRoutes } from '#src/modules/banners/banners.routes.js';
import { bookingRoutes } from '#src/modules/bookings/bookings.routes.js';
import { cartRoutes } from '#src/modules/cart/cart.routes.js';
import {
  coachAdminRoutes,
  coachRoutes,
  coachingAdminRoutes,
  coachingRoutes,
} from '#src/modules/coaching/coaching.routes.js';
import { coachPlanRoutes, enrollmentRoutes } from '#src/modules/coaching/plans.routes.js';
import { coachTrialRoutes, trialRoutes } from '#src/modules/coaching/trials.routes.js';
import { adminBookingRoutes, adminTurfRoutes } from '#src/modules/turf-ops/turf-ops.routes.js';
import { healthRoutes } from '#src/modules/health/health.routes.js';
import { loyaltyRoutes } from '#src/modules/loyalty/loyalty.routes.js';
import { notificationRoutes } from '#src/modules/notifications/notifications.routes.js';
import { orderRoutes } from '#src/modules/orders/orders.routes.js';
import { paymentPlatformRoutes } from '#src/modules/payments/payment-platform.routes.js';
import { paymentRoutes } from '#src/modules/payments/payments.routes.js';
import { ownerRoutes } from '#src/modules/owners/owners.routes.js';
import { referralRoutes } from '#src/modules/referrals/referrals.routes.js';
import { squadRoutes } from '#src/modules/squad/squad.routes.js';
import { tournamentRoutes } from '#src/modules/tournaments/tournaments.routes.js';
import {
  partnerRoutes,
  turfBookingRoutes,
  turfSlotBookingRoutes,
} from '#src/modules/turf-bookings/turf-bookings.routes.js';
import { turfRoutes } from '#src/modules/turfs/turfs.routes.js';
import { v1Routes } from '#src/modules/v1/v1.routes.js';
import { webhookRoutes } from '#src/modules/webhooks/webhooks.routes.js';
import { whatsappRoutes } from '#src/modules/whatsapp/whatsapp.routes.js';

/**
 * Root API router, mounted at `config.server.apiPrefix` (default `/api`).
 * Register every feature module here.
 */
export const apiRouter = Router();

apiRouter.use('/health', healthRoutes);
apiRouter.use('/auth', authRoutes);
apiRouter.use('/account', accountRoutes);
// Slot booking routes first (/turfs/:turfId/availability, POST /turfs/:turfId/bookings); the
// older turf routes answer every other /turfs path.
apiRouter.use('/turfs', turfSlotBookingRoutes);
apiRouter.use('/turfs', turfRoutes);
apiRouter.use('/turf-bookings', turfBookingRoutes);
apiRouter.use('/partners', partnerRoutes);
apiRouter.use('/tournaments', tournamentRoutes);
// Partner App routes are also served under /owners/me/... (the path in the first
// Partner App design); the rest of /owners stays with ownerRoutes.
apiRouter.use('/owners', (req, res, next) =>
  /^\/me(\/|$)/.test(req.path) ? partnerRoutes(req, res, next) : next(),
);
apiRouter.use('/owners', ownerRoutes);
apiRouter.use('/loyalty', loyaltyRoutes);
apiRouter.use('/referrals', referralRoutes);
apiRouter.use('/squad', squadRoutes);
apiRouter.use('/notifications', notificationRoutes);
apiRouter.use('/account', accountRoutes);
// Before /admin: banner and coaching routes use the standard response format, not the legacy one.
apiRouter.use('/admin/banners', bannerAdminRoutes);
apiRouter.use('/admin/coaches', coachAdminRoutes);
apiRouter.use('/admin/coaching', coachingAdminRoutes);
apiRouter.use('/admin/bookings', adminBookingRoutes);
apiRouter.use('/admin/turfs', adminTurfRoutes);
apiRouter.use('/admin/account-deletions', accountDeletionAdminRoutes);
apiRouter.use('/admin', adminRoutes);
apiRouter.use('/banners', bannerRoutes);
apiRouter.use('/bookings', bookingRoutes);
apiRouter.use('/coaching/trials', trialRoutes);
apiRouter.use('/coaching/enrollments', enrollmentRoutes);
apiRouter.use('/coaching', coachingRoutes);
// Trial and plan routes first (/coaches/me/trials, /coaches/me/plans, /coaches/:coachId/plans...),
// then the profiles (/coaches/:coachId would match them otherwise).
apiRouter.use('/coaches', coachTrialRoutes);
apiRouter.use('/coaches', coachPlanRoutes);
apiRouter.use('/coaches', coachRoutes);
apiRouter.use('/cart', cartRoutes);
apiRouter.use('/orders', orderRoutes);
apiRouter.use('/payment', paymentRoutes);
apiRouter.use('/payments', paymentPlatformRoutes);
apiRouter.use('/webhook', webhookRoutes);
apiRouter.use('/hellotick', whatsappRoutes);
apiRouter.use('/v1', v1Routes);
