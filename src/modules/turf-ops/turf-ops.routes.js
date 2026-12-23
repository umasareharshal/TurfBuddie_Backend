import { Router } from 'express';

import { sendCreated, sendSuccess } from '#src/core/http/api-response.js';
import { appCheck } from '#src/middlewares/app-check.js';
import { requireAdmin } from '#src/middlewares/auth.js';
import { validate } from '#src/middlewares/validate.js';

import {
  adminLedgerQuery,
  disableBody,
  enableBody,
  lookupQuery,
  offlineBookingBody,
  partnerLedgerQuery,
  scheduleQuery,
  turfParams,
} from './turf-ops.schema.js';
import { turfOpsService } from './turf-ops.service.js';

const firstIssue = { firstIssueMessage: true };

/**
 * Day schedule, disable / enable hours and offline bookings of one turf. Mounted twice: under
 * /api/partners/me/turfs/:turfId (owner, own turfs; admins pass) and /api/admin/turfs/:turfId.
 * The caller must already be authenticated as an owner or admin.
 */
function turfOperations() {
  const router = Router({ mergeParams: true });

  router.get(
    '/schedule',
    validate({ params: turfParams, query: scheduleQuery }),
    async (req, res) => {
      sendSuccess(res, await turfOpsService.schedule(req.auth, req.params.turfId, req.query));
    },
  );

  router.post(
    '/schedule/disable',
    validate({ params: turfParams, body: disableBody }, firstIssue),
    async (req, res) => {
      const result = await turfOpsService.disable(
        req.auth,
        req.params.turfId,
        req.body,
        undefined,
        req.log,
      );
      req.log.info({ turfId: req.params.turfId, ...result }, 'Turf slots disabled');
      sendSuccess(res, result);
    },
  );

  router.post(
    '/schedule/enable',
    validate({ params: turfParams, body: enableBody }, firstIssue),
    async (req, res) => {
      const result = await turfOpsService.enable(
        req.auth,
        req.params.turfId,
        req.body,
        undefined,
        req.log,
      );
      req.log.info({ turfId: req.params.turfId, ...result }, 'Turf slots enabled');
      sendSuccess(res, result);
    },
  );

  router.post(
    '/offline-bookings',
    validate({ params: turfParams, body: offlineBookingBody }, firstIssue),
    async (req, res) => {
      const result = await turfOpsService.createOfflineBooking(
        req.auth,
        req.params.turfId,
        req.body,
        undefined,
        req.log,
      );
      const { booking } = result;
      req.log.info(
        {
          turfId: booking.turfId,
          bookingId: booking.id,
          date: booking.date,
          slots: booking.slotCount,
          amount: booking.payment.amount,
          by: booking.bookedBy,
        },
        'Offline booking created',
      );
      sendCreated(res, result);
    },
  );

  return router;
}

/** Added to the Partner routes (/api/partners/me/..., also /api/owners/me/...). */
export const partnerTurfOpsRoutes = Router();

partnerTurfOpsRoutes.get(
  '/me/bookings',
  validate({ query: partnerLedgerQuery }),
  async (req, res) => {
    sendSuccess(res, await turfOpsService.listBookings(req.auth, req.query));
  },
);

partnerTurfOpsRoutes.get(
  '/me/customers/lookup',
  validate({ query: lookupQuery }),
  async (req, res) => {
    sendSuccess(res, await turfOpsService.lookupCustomer(req.auth, req.query.phone));
  },
);

partnerTurfOpsRoutes.use('/me/turfs/:turfId', turfOperations());

/** Mounted at /api/admin/bookings: every turf's bookings and revenue. */
export const adminBookingRoutes = Router();

adminBookingRoutes.use(appCheck(), requireAdmin());

adminBookingRoutes.get('/', validate({ query: adminLedgerQuery }), async (req, res) => {
  sendSuccess(res, await turfOpsService.listBookings(req.auth, req.query));
});

/** Mounted at /api/admin/turfs: the same turf operations for any turf. */
export const adminTurfRoutes = Router();

adminTurfRoutes.use(appCheck(), requireAdmin());

adminTurfRoutes.get('/customers/lookup', validate({ query: lookupQuery }), async (req, res) => {
  sendSuccess(res, await turfOpsService.lookupCustomer(req.auth, req.query.phone));
});

adminTurfRoutes.use('/:turfId', turfOperations());
