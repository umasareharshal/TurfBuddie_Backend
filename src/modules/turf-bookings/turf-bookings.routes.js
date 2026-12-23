import { Router } from 'express';

import { BadRequestError } from '#src/core/errors/index.js';
import { sendCreated, sendSuccess } from '#src/core/http/api-response.js';
import { appCheck } from '#src/middlewares/app-check.js';
import { requireAuth, requireRole } from '#src/middlewares/auth.js';
import { ipRateLimit } from '#src/middlewares/rate-limit.js';
import { validate } from '#src/middlewares/validate.js';

import { partnerOwnerRoutes } from '#src/modules/owners/owner-portal.routes.js';
import { partnerTurfOpsRoutes } from '#src/modules/turf-ops/turf-ops.routes.js';

import { STATE_TABLE } from './turf-booking-states.js';
import {
  availabilityQuery,
  bookBody,
  bookingIdParams,
  cancelDateBody,
  createSlotBody,
  outcomeBody,
  partnerBookingsQuery,
  reasonBody,
  slotDateParams,
  slotParams,
  turfIdParams,
  updateSlotBody,
} from './turf-bookings.schema.js';
import { turfBookingsService } from './turf-bookings.service.js';
import { turfSlotsService } from './turf-slots.service.js';

const firstIssue = { firstIssueMessage: true };
// Apps refresh the slot grid often; several phones may share one IP.
const availabilityLimit = ipRateLimit({ windowMs: 60_000, limit: 120 });
const bookLimit = ipRateLimit({ windowMs: 60_000, limit: 20 });

/** The `Idempotency-Key` header, when the body has no idempotencyKey. */
function idempotencyKey(req) {
  const header = req.get('Idempotency-Key')?.trim();
  if (req.body.idempotencyKey || !header) return req.body.idempotencyKey;
  if (header.length < 8 || header.length > 100) {
    throw new BadRequestError('Idempotency-Key must be 8 to 100 characters');
  }
  return header;
}

// ---------------------------------------------------------------------------------------------
// /api/turfs/:turfId/... (mounted before the older turf routes, which answer other paths)
// ---------------------------------------------------------------------------------------------

export const turfSlotBookingRoutes = Router();

turfSlotBookingRoutes.use(appCheck());

// GET /api/turfs/:turfId/availability?date=YYYY-MM-DD&sport= (public): every slot that day with
// price, status (available | full | blocked | past) and spotsLeft
turfSlotBookingRoutes.get(
  '/:turfId/availability',
  availabilityLimit,
  validate({ params: turfIdParams, query: availabilityQuery }, firstIssue),
  async (req, res) => {
    sendSuccess(res, await turfBookingsService.availability(req.params.turfId, req.query));
  },
);

// POST /api/turfs/:turfId/bookings { slotId, date, sport?, format?, idempotencyKey? }
// (+ optional Idempotency-Key header). 201 { booking, payment } for a new booking; 200 for a
// repeat (same key, or the customer's own unpaid hold on that slot date). payment is null for
// free slots (confirmed at once); otherwise open Razorpay Checkout with payment.checkout, then
// poll GET /api/payments/:paymentId.
turfSlotBookingRoutes.post(
  '/:turfId/bookings',
  bookLimit,
  requireAuth(),
  validate({ params: turfIdParams, body: bookBody }, firstIssue),
  async (req, res) => {
    const body = { ...req.body, idempotencyKey: idempotencyKey(req) };
    const { created, ...result } = await turfBookingsService.book(
      req.auth,
      req.params.turfId,
      body,
      req.log,
    );
    if (created) sendCreated(res, result);
    else sendSuccess(res, result);
  },
);

// ---------------------------------------------------------------------------------------------
// /api/turf-bookings/... (the customer's own bookings)
// ---------------------------------------------------------------------------------------------

export const turfBookingRoutes = Router();

turfBookingRoutes.use(appCheck());

// GET /api/turf-bookings/states (public): the badge each app shows per booking, payment and
// refund status
turfBookingRoutes.get('/states', (_req, res) => {
  sendSuccess(res, STATE_TABLE);
});

turfBookingRoutes.get('/mine', requireAuth(), async (req, res) => {
  sendSuccess(res, { bookings: await turfBookingsService.listMine(req.auth.uid) });
});

turfBookingRoutes.get(
  '/:bookingId',
  requireAuth(),
  validate({ params: bookingIdParams }),
  async (req, res) => {
    sendSuccess(res, {
      booking: await turfBookingsService.getMine(req.auth.uid, req.params.bookingId),
    });
  },
);

// POST /api/turf-bookings/:bookingId/cancel: Checkout closed (unpaid: Razorpay is asked first;
// 409 while it is still authorizing) or a confirmed booking before the cut-off (refund %).
turfBookingRoutes.post(
  '/:bookingId/cancel',
  bookLimit,
  requireAuth(),
  validate({ params: bookingIdParams }),
  async (req, res) => {
    sendSuccess(res, {
      booking: await turfBookingsService.cancelByCustomer(
        req.auth.uid,
        req.params.bookingId,
        req.log,
      ),
    });
  },
);

// ---------------------------------------------------------------------------------------------
// /api/partners/me/... (Partner App: turf owners; admins for every turf)
// ---------------------------------------------------------------------------------------------

export const partnerRoutes = Router();

partnerRoutes.use(appCheck(), requireRole('owner'));

partnerRoutes.get('/me/turfs', async (req, res) => {
  sendSuccess(res, { turfs: await turfSlotsService.listTurfs(req.auth) });
});

partnerRoutes.get(
  '/me/turfs/:turfId/slots',
  validate({ params: turfIdParams }),
  async (req, res) => {
    sendSuccess(res, await turfSlotsService.list(req.auth, req.params.turfId));
  },
);

partnerRoutes.post(
  '/me/turfs/:turfId/slots',
  validate({ params: turfIdParams, body: createSlotBody }, firstIssue),
  async (req, res) => {
    sendCreated(res, await turfSlotsService.create(req.auth, req.params.turfId, req.body));
  },
);

partnerRoutes.patch(
  '/me/turfs/:turfId/slots/:slotId',
  validate({ params: slotParams, body: updateSlotBody }, firstIssue),
  async (req, res) => {
    sendSuccess(
      res,
      await turfSlotsService.update(req.auth, req.params.turfId, req.params.slotId, req.body),
    );
  },
);

partnerRoutes.post(
  '/me/turfs/:turfId/slots/:slotId/cancel-date',
  validate({ params: slotParams, body: cancelDateBody }, firstIssue),
  async (req, res) => {
    sendSuccess(
      res,
      await turfSlotsService.cancelDate(
        req.auth,
        req.params.turfId,
        req.params.slotId,
        req.body,
        req.log,
      ),
    );
  },
);

partnerRoutes.delete(
  '/me/turfs/:turfId/slots/:slotId/cancel-date/:date',
  validate({ params: slotDateParams }, firstIssue),
  async (req, res) => {
    sendSuccess(
      res,
      await turfSlotsService.reopenDate(
        req.auth,
        req.params.turfId,
        req.params.slotId,
        req.params.date,
      ),
    );
  },
);

partnerRoutes.get(
  '/me/turfs/:turfId/bookings',
  validate({ params: turfIdParams, query: partnerBookingsQuery }, firstIssue),
  async (req, res) => {
    sendSuccess(
      res,
      await turfBookingsService.listForPartner(req.auth, req.params.turfId, req.query),
    );
  },
);

partnerRoutes.post(
  '/me/bookings/:bookingId/outcome',
  validate({ params: bookingIdParams, body: outcomeBody }, firstIssue),
  async (req, res) => {
    sendSuccess(res, {
      booking: await turfBookingsService.markOutcome(
        req.auth,
        req.params.bookingId,
        req.body.outcome,
      ),
    });
  },
);

partnerRoutes.post(
  '/me/bookings/:bookingId/cancel',
  validate({ params: bookingIdParams, body: reasonBody }, firstIssue),
  async (req, res) => {
    sendSuccess(res, {
      booking: await turfBookingsService.cancelByPartner(
        req.auth,
        req.params.bookingId,
        req.body,
        req.log,
      ),
    });
  },
);

// The owner's profile and turf details / edits (src/modules/owners/owner-portal.routes.js).
partnerRoutes.use(partnerOwnerRoutes);

// Hourly day schedule, disable / enable hours, offline bookings, bookings + revenue
// (src/modules/turf-ops).
partnerRoutes.use(partnerTurfOpsRoutes);
