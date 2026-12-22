import { Router } from 'express';

import { sendCreated, sendSuccess } from '#src/core/http/api-response.js';
import { appCheck } from '#src/middlewares/app-check.js';
import { requireAuth } from '#src/middlewares/auth.js';
import { ipRateLimit } from '#src/middlewares/rate-limit.js';
import { validate } from '#src/middlewares/validate.js';

import {
  browseQuery,
  createListingBody,
  incomingInvitesQuery,
  inviteBody,
  inviteIdParams,
  listingIdParams,
  outcomeBody,
  sentInvitesQuery,
} from './squad.schema.js';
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

// POST /api/squad/listings/:listingId/invite { message? } : a captain invites this player.
// Nothing is shared until the player accepts in Fill My Squad > Invites.
const inviteHandler = async (req, res) => {
  const { created, ...result } = await squadService.invite(
    req.auth,
    req.params.listingId,
    req.body ?? {},
  );
  (created ? sendCreated : sendSuccess)(res, result);
};
squadRoutes.post(
  '/listings/:listingId/invite',
  writeLimit,
  validate({ params: listingIdParams, body: inviteBody }, firstIssue),
  inviteHandler,
);
// Old name of /invite (it used to take the player at once and return their phone). Kept for
// older apps: it now sends an invite too, and returns no contact details.
squadRoutes.post(
  '/listings/:listingId/pick',
  writeLimit,
  validate({ params: listingIdParams, body: inviteBody }, firstIssue),
  inviteHandler,
);

// ---- invites (the accept / reject flow lives here, not in push notifications) -----------------

// GET /api/squad/invites/incoming?status=pending|accepted|rejected|cancelled|expired|all
// Invites I received as a player, newest first (default: pending), with canAccept / canReject.
squadRoutes.get(
  '/invites/incoming',
  validate({ query: incomingInvitesQuery }, firstIssue),
  async (req, res) => {
    sendSuccess(res, { invites: await squadService.listIncoming(req.auth.uid, req.query) });
  },
);

// GET /api/squad/invites/sent?status= : invites I sent as a captain, newest first (default: all).
// player.phone / whatsapp only on accepted ones.
squadRoutes.get(
  '/invites/sent',
  validate({ query: sentInvitesQuery }, firstIssue),
  async (req, res) => {
    sendSuccess(res, { invites: await squadService.listSent(req.auth.uid, req.query) });
  },
);

// POST /api/squad/invites/:inviteId/accept : the invited player accepts (unlocks their contact).
squadRoutes.post(
  '/invites/:inviteId/accept',
  writeLimit,
  validate({ params: inviteIdParams }),
  async (req, res) => {
    sendSuccess(res, await squadService.acceptInvite(req.auth.uid, req.params.inviteId));
  },
);

// POST /api/squad/invites/:inviteId/reject : the invited player declines (contact stays hidden).
squadRoutes.post(
  '/invites/:inviteId/reject',
  writeLimit,
  validate({ params: inviteIdParams }),
  async (req, res) => {
    sendSuccess(res, await squadService.rejectInvite(req.auth.uid, req.params.inviteId));
  },
);

// DELETE /api/squad/invites/:inviteId : the captain withdraws a pending invite.
squadRoutes.delete('/invites/:inviteId', validate({ params: inviteIdParams }), async (req, res) => {
  sendSuccess(res, await squadService.cancelInvite(req.auth.uid, req.params.inviteId));
});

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
