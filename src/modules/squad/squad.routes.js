import { Router } from 'express';

import { sendCreated, sendSuccess } from '#src/core/http/api-response.js';
import { appCheck } from '#src/middlewares/app-check.js';
import { requireAuth } from '#src/middlewares/auth.js';
import { ipRateLimit } from '#src/middlewares/rate-limit.js';
import { validate } from '#src/middlewares/validate.js';

import { browseQuery, createListingBody, listingIdParams, outcomeBody } from './squad.schema.js';
import { squadService } from './squad.service.js';

const firstIssue = { firstIssueMessage: true };
const writeLimit = ipRateLimit({ windowMs: 60_000, limit: 20 });

/** Mounted at /api/squad (Fill My Squad). Every route needs a logged-in user. */
export const squadRoutes = Router();

squadRoutes.use(appCheck(), requireAuth());

// POST /api/squad/listings { sport, city, area?, date, from, to, skillLevel, position?, note? }
squadRoutes.post(
  '/listings',
  writeLimit,
  validate({ body: createListingBody }, firstIssue),
  async (req, res) => {
    sendCreated(res, { listing: await squadService.create(req.auth, req.body) });
  },
);

// GET /api/squad/listings?sport=&city=&date= : other players available to play
squadRoutes.get('/listings', validate({ query: browseQuery }, firstIssue), async (req, res) => {
  sendSuccess(res, { listings: await squadService.browse(req.auth.uid, req.query) });
});

// GET /api/squad/listings/me : my own listings
squadRoutes.get('/listings/me', async (req, res) => {
  sendSuccess(res, { listings: await squadService.listMine(req.auth.uid) });
});

// GET /api/squad/listings/picked : players I picked as a captain
squadRoutes.get('/listings/picked', async (req, res) => {
  sendSuccess(res, { listings: await squadService.listPicked(req.auth.uid) });
});

// DELETE /api/squad/listings/:listingId : remove my listing (while not picked)
squadRoutes.delete(
  '/listings/:listingId',
  validate({ params: listingIdParams }),
  async (req, res) => {
    sendSuccess(res, {
      listing: await squadService.remove(req.auth.uid, req.params.listingId),
    });
  },
);

// POST /api/squad/listings/:listingId/pick : a captain takes this player
squadRoutes.post(
  '/listings/:listingId/pick',
  writeLimit,
  validate({ params: listingIdParams }),
  async (req, res) => {
    sendSuccess(res, { listing: await squadService.pick(req.auth, req.params.listingId) });
  },
);

// POST /api/squad/listings/:listingId/outcome { outcome: played | no_show, rating?: 1-5 }
squadRoutes.post(
  '/listings/:listingId/outcome',
  validate({ params: listingIdParams, body: outcomeBody }, firstIssue),
  async (req, res) => {
    sendSuccess(
      res,
      await squadService.reportOutcome(req.auth.uid, req.params.listingId, req.body),
    );
  },
);
