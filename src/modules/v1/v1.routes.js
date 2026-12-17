import { Router } from 'express';

import { validate } from '#src/middlewares/validate.js';

import { requireV1ApiKey } from './v1-auth.js';
import { v1Errors, v1Route } from './v1-http.js';
import {
  bookBody,
  dateQuery,
  ownerQuery,
  playerBookingsQuery,
  toggleBody,
  venueIdParams,
  venuesQuery,
  verifyOwnerBody,
} from './v1.schema.js';
import { v1Service } from './v1.service.js';

const check = (schemas) => validate(schemas, { firstIssueMessage: true });
const ownerOf = (input) => ({ email: input.email, ownerPhone: input.owner_phone });

/**
 * Mounted at /api/v1. Partner API for the HelloTick WhatsApp bot. API key only (no Firebase
 * login, no App Check). Responses: { success: true, ... } / { success: false, message }.
 */
export const v1Routes = Router();

v1Routes.use(v1Errors, requireV1ApiKey());

v1Routes.get(
  '/venues',
  check({ query: venuesQuery }),
  v1Route(async (req, res) => {
    res.json({ success: true, ...(await v1Service.venues(req.query, req.v1)) });
  }, 'Failed to fetch venues'),
);

v1Routes.get(
  '/venues/:venueId/slots',
  check({ params: venueIdParams, query: dateQuery }),
  v1Route(async (req, res) => {
    res.json({
      success: true,
      ...(await v1Service.venueSlots(req.params.venueId, req.query.date, req.v1)),
    });
  }, 'Failed to fetch slots'),
);

v1Routes.post(
  '/venues/:venueId/book',
  check({ params: venueIdParams, body: bookBody }),
  v1Route(async (req, res) => {
    const result = await v1Service.book(req.params.venueId, req.body, req.v1);
    if (result.conflict) {
      res.status(409).json({ success: false, message: 'Slot already booked', slot: result.slot });
      return;
    }
    res.json({ success: true, message: 'Booking confirmed', booking: result.booking });
  }, 'Failed to create booking'),
);

v1Routes.get(
  '/player/bookings',
  check({ query: playerBookingsQuery }),
  v1Route(async (req, res) => {
    res.json({ success: true, bookings: await v1Service.playerBookings(req.query.phone, req.v1) });
  }, 'Failed to fetch bookings'),
);

v1Routes.post(
  '/owner/verify-email',
  check({ body: verifyOwnerBody }),
  v1Route(async (req, res) => {
    const owner = await v1Service.verifyOwner(ownerOf(req.body), req.v1);
    res.json({
      success: true,
      message: 'Owner verified. Send email and owner_phone with every owner request.',
      owner,
    });
  }, 'Failed to verify email'),
);

v1Routes.get(
  '/owner/dashboard',
  check({ query: ownerQuery }),
  v1Route(async (req, res) => {
    res.json({
      success: true,
      ...(await v1Service.ownerDashboard(ownerOf(req.query), req.query.date, req.v1)),
    });
  }, 'Failed to fetch dashboard'),
);

v1Routes.get(
  '/owner/report',
  check({ query: ownerQuery }),
  v1Route(async (req, res) => {
    res.json({
      success: true,
      ...(await v1Service.ownerReport(ownerOf(req.query), req.query.date, req.v1)),
    });
  }, 'Failed to fetch report'),
);

v1Routes.get(
  '/owner/slots',
  check({ query: ownerQuery }),
  v1Route(async (req, res) => {
    res.json({
      success: true,
      ...(await v1Service.ownerSlots(ownerOf(req.query), req.query.date, req.v1)),
    });
  }, 'Failed to fetch slots'),
);

v1Routes.post(
  '/owner/slot/toggle',
  check({ body: toggleBody }),
  v1Route(async (req, res) => {
    res.json({ success: true, ...(await v1Service.toggleSlot(req.body, req.v1)) });
  }, 'Failed to toggle slot'),
);
