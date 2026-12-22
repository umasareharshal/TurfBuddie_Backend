import { Router } from 'express';

import { legacyErrors, legacyRoute } from '#src/core/http/legacy.js';
import { appCheck } from '#src/middlewares/app-check.js';
import { optionalAuth, requireAdmin, requireAuth } from '#src/middlewares/auth.js';
import { ipRateLimit } from '#src/middlewares/rate-limit.js';
import { validate } from '#src/middlewares/validate.js';

import { tournamentRegistrationService } from './tournament-registration.service.js';
import { tournamentsController } from './tournaments.controller.js';
import {
  createTournamentBody,
  linkTurfBody,
  registerTeamBody,
  registrationIdParams,
  tournamentIdParams,
} from './tournaments.schema.js';

const paymentLimit = ipRateLimit({ windowMs: 60_000, limit: 20 });

/** Mounted at /api/tournaments. */
export const tournamentRoutes = Router();

tournamentRoutes.use(legacyErrors, appCheck());

tournamentRoutes.get('/', legacyRoute(tournamentsController.list, 'Failed to fetch tournaments'));

// The old route had no auth at all: anyone could create tournaments.
tournamentRoutes.post(
  '/',
  requireAdmin(),
  validate({ body: createTournamentBody }, { message: 'Invalid tournament data' }),
  legacyRoute(tournamentsController.create, 'Failed to create tournament'),
);

// The caller's own registrations. Declared before any "/:id" route so "my-registrations"
// is never read as a tournament id.
tournamentRoutes.get(
  '/my-registrations',
  requireAuth(),
  legacyRoute(async (req, res) => {
    res.json({ registrations: await tournamentRegistrationService.listForUser(req.auth.uid) });
  }, 'Failed to fetch registrations'),
);

tournamentRoutes.get(
  '/my-registrations/:registrationId',
  requireAuth(),
  validate({ params: registrationIdParams }),
  legacyRoute(async (req, res) => {
    res.json(
      await tournamentRegistrationService.getForUser(req.params.registrationId, req.auth.uid),
    );
  }, 'Failed to fetch the registration'),
);

// Public tournament details (details page and shared links): same fields as a list item.
tournamentRoutes.get(
  '/:id',
  validate({ params: tournamentIdParams }),
  legacyRoute(tournamentsController.getById, 'Failed to fetch tournament'),
);

// Admin: the turf the tournament is played at. Its owner is then notified of every team
// registration (push + in-app notification).
tournamentRoutes.patch(
  '/:id/turf',
  requireAdmin(),
  validate({ params: tournamentIdParams, body: linkTurfBody }, { firstIssueMessage: true }),
  legacyRoute(tournamentsController.linkTurf, 'Failed to link the turf'),
);

tournamentRoutes.get(
  '/:id/teams',
  optionalAuth(),
  validate({ params: tournamentIdParams }),
  legacyRoute(tournamentsController.listTeams, 'Error fetching teams'),
);

// Logged in: writes the registration and its payment, returns the checkout. The owner is the
// token's uid (any user id in the body is ignored); one team per user. After checkout the app
// polls GET /api/payments/:paymentId until the status is final (fulfilled: result
// { registrationId, teamId }); the Razorpay webhook completes the payment. A full tournament
// or a second team is refunded automatically (payment status rejected / refunded).
tournamentRoutes.post(
  '/:id/register-team',
  paymentLimit,
  requireAuth(),
  validate(
    { params: tournamentIdParams, body: registerTeamBody },
    { message: 'Missing required team registration fields', firstIssueMessage: true },
  ),
  legacyRoute(async (req, res) => {
    res.json(
      await tournamentRegistrationService.registerTeam(req.params.id, req.body, req.auth.uid, {
        log: req.log,
      }),
    );
  }, 'Team registration error'),
);
