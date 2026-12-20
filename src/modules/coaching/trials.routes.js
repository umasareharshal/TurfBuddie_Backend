import { Router } from 'express';

import { sendCreated, sendSuccess } from '#src/core/http/api-response.js';
import { appCheck } from '#src/middlewares/app-check.js';
import { requireAuth, requireRole } from '#src/middlewares/auth.js';
import { ipRateLimit } from '#src/middlewares/rate-limit.js';
import { validate } from '#src/middlewares/validate.js';

import { reasonBody } from './coaching.schema.js';
import { TRIAL_STATUS } from './trial.model.js';
import { adminTrialSlots, ownTrialSlots } from './trial-slots.service.js';
import {
  acceptProposalBody,
  adminRefundBody,
  adminTrialsQuery,
  availabilityBody,
  cancelSlotDateBody,
  coachSlotParams,
  coachTrialParams,
  coachTrialsQuery,
  proposeBody,
  requestTrialBody,
  rescheduleBody,
  slotIdParams,
  trialCommissionBody,
  trialIdParams,
  trialLedgerQuery,
  trialSettingsBody,
  trialSlotBody,
  trialSlotPatchBody,
  trialTimesQuery,
} from './trials.schema.js';
import { coachPayouts } from './coach-payouts.js';
import { trialsService } from './trials.service.js';

const firstIssue = { firstIssueMessage: true };
const trialLimit = ipRateLimit({ windowMs: 60_000, limit: 20 });

// ---------------------------------------------------------------------------------------------
// /api/coaches/... (mounted before the coach profile routes)
// ---------------------------------------------------------------------------------------------

export const coachTrialRoutes = Router();

coachTrialRoutes.use(appCheck());

// GET /api/coaches/me/trials?period=upcoming|past (coach)
coachTrialRoutes.get(
  '/me/trials',
  requireRole('coach'),
  validate({ query: coachTrialsQuery }, firstIssue),
  async (req, res) => {
    sendSuccess(res, { trials: await trialsService.listForCoach(req.auth.uid, req.query.period) });
  },
);

// GET /api/coaches/me/trial-ledger?from=YYYY-MM-DD&to=YYYY-MM-DD (coach): every trial lead,
// paid and free, with commission, refunds and the coach's net earning
coachTrialRoutes.get(
  '/me/trial-ledger',
  requireRole('coach'),
  validate({ query: trialLedgerQuery }, firstIssue),
  async (req, res) => {
    sendSuccess(res, await trialsService.ledgerForCoach(req.auth.uid, req.query));
  },
);

// POST /api/coaches/me/trials/:trialId/propose { date, time, reason? } (coach)
coachTrialRoutes.post(
  '/me/trials/:trialId/propose',
  requireRole('coach'),
  validate({ params: trialIdParams, body: proposeBody }, firstIssue),
  async (req, res) => {
    const trial = await trialsService.propose(req.auth.uid, req.params.trialId, req.body, req.log);
    sendSuccess(res, { trial });
  },
);

for (const [path, outcome] of [
  ['complete', TRIAL_STATUS.COMPLETED],
  ['no-show', TRIAL_STATUS.NO_SHOW],
]) {
  // POST /api/coaches/me/trials/:trialId/complete | /no-show (coach)
  coachTrialRoutes.post(
    `/me/trials/:trialId/${path}`,
    requireRole('coach'),
    validate({ params: trialIdParams }),
    async (req, res) => {
      sendSuccess(res, {
        trial: await trialsService.markOutcome(req.auth.uid, req.params.trialId, outcome, req.log),
      });
    },
  );
}

// POST /api/coaches/me/trials/:trialId/cancel { reason } (coach): one trial, paid ones refunded
coachTrialRoutes.post(
  '/me/trials/:trialId/cancel',
  requireRole('coach'),
  validate({ params: trialIdParams, body: reasonBody }, firstIssue),
  async (req, res) => {
    sendSuccess(res, {
      trial: await trialsService.cancelByCoach(req.auth.uid, req.params.trialId, req.body, req.log),
    });
  },
);

// ---- The coach's trial slots and weekly hours (coach)

// GET /api/coaches/me/trial-slots -> { slots }
coachTrialRoutes.get('/me/trial-slots', requireRole('coach'), async (req, res) => {
  sendSuccess(res, { slots: await ownTrialSlots.list(req.auth.uid) });
});

// POST /api/coaches/me/trial-slots { days: 'daily' | ['mon', ...], start, durationMinutes?,
//   mode, venueKey?, sportId, capacity?, price?, ageGroups?, skillLevels?, validFrom?,
//   validUntil?, note? } -> 201 { slot, slots }
coachTrialRoutes.post(
  '/me/trial-slots',
  requireRole('coach'),
  validate({ body: trialSlotBody }, firstIssue),
  async (req, res) => {
    sendCreated(res, await ownTrialSlots.create(req.auth.uid, req.body));
  },
);

// PATCH /api/coaches/me/trial-slots/:slotId { any slot field, active? } -> { slot }
coachTrialRoutes.patch(
  '/me/trial-slots/:slotId',
  requireRole('coach'),
  validate({ params: slotIdParams, body: trialSlotPatchBody }, firstIssue),
  async (req, res) => {
    sendSuccess(res, await ownTrialSlots.update(req.auth.uid, req.params.slotId, req.body));
  },
);

// DELETE /api/coaches/me/trial-slots/:slotId -> { slot } (retired; booked dates still happen)
coachTrialRoutes.delete(
  '/me/trial-slots/:slotId',
  requireRole('coach'),
  validate({ params: slotIdParams }),
  async (req, res) => {
    sendSuccess(res, await ownTrialSlots.remove(req.auth.uid, req.params.slotId));
  },
);

// POST /api/coaches/me/trial-slots/:slotId/cancel-date { date, reason }
//   -> { slot, cancelledTrials } (bookings cancelled, paid ones refunded in full)
coachTrialRoutes.post(
  '/me/trial-slots/:slotId/cancel-date',
  requireRole('coach'),
  validate({ params: slotIdParams, body: cancelSlotDateBody }, firstIssue),
  async (req, res) => {
    sendSuccess(
      res,
      await ownTrialSlots.cancelDate(req.auth.uid, req.params.slotId, req.body, req.log),
    );
  },
);

// PUT /api/coaches/me/availability { availability: [{ day, start, end }] } (IST): weekly working
// hours, for one-to-one plan classes -> { availability }
coachTrialRoutes.put(
  '/me/availability',
  requireRole('coach'),
  validate({ body: availabilityBody }, firstIssue),
  async (req, res) => {
    sendSuccess(res, {
      availability: await ownTrialSlots.setAvailability(req.auth.uid, req.body.availability),
    });
  },
);

// GET /api/coaches/:coachId/trial-times?sportId=&mode= (public): the coach's trial slots on
// each bookable date, with spotsLeft / full
coachTrialRoutes.get(
  '/:coachId/trial-times',
  validate({ params: coachTrialParams, query: trialTimesQuery }, firstIssue),
  async (req, res) => {
    sendSuccess(res, await trialsService.availableTimes(req.params.coachId, req.query));
  },
);

// POST /api/coaches/:coachId/trials (logged in): book a trial
coachTrialRoutes.post(
  '/:coachId/trials',
  trialLimit,
  requireAuth(),
  validate({ params: coachTrialParams, body: requestTrialBody }, firstIssue),
  async (req, res) => {
    sendCreated(res, await trialsService.request(req.auth, req.params.coachId, req.body, req.log));
  },
);

// ---------------------------------------------------------------------------------------------
// /api/coaching/trials (the customer's own trials)
// ---------------------------------------------------------------------------------------------

export const trialRoutes = Router();

trialRoutes.use(appCheck());

// Paid trials: after checkout the app polls GET /api/payments/:paymentId (paymentId from the
// booking response; result { trialId }) until it is final, then reads the trial here. The
// Razorpay webhook completes the payment.

trialRoutes.get('/', requireAuth(), async (req, res) => {
  sendSuccess(res, { trials: await trialsService.listMine(req.auth.uid) });
});

trialRoutes.get(
  '/:trialId',
  requireAuth(),
  validate({ params: trialIdParams }),
  async (req, res) => {
    sendSuccess(res, { trial: await trialsService.getMine(req.auth.uid, req.params.trialId) });
  },
);

trialRoutes.post(
  '/:trialId/cancel',
  requireAuth(),
  validate({ params: trialIdParams }),
  async (req, res) => {
    sendSuccess(res, {
      trial: await trialsService.cancelByCustomer(req.auth.uid, req.params.trialId, req.log),
    });
  },
);

trialRoutes.post(
  '/:trialId/reschedule',
  requireAuth(),
  validate({ params: trialIdParams, body: rescheduleBody }, firstIssue),
  async (req, res) => {
    sendSuccess(res, {
      trial: await trialsService.reschedule(req.auth.uid, req.params.trialId, req.body, req.log),
    });
  },
);

// POST /api/coaching/trials/:trialId/accept-proposal { proposedStart? }: confirmed at the
// coach's new time (409 when the proposal changed meanwhile or the time is no longer free)
trialRoutes.post(
  '/:trialId/accept-proposal',
  requireAuth(),
  validate({ params: trialIdParams, body: acceptProposalBody }, firstIssue),
  async (req, res) => {
    sendSuccess(res, {
      trial: await trialsService.acceptProposal(
        req.auth.uid,
        req.params.trialId,
        req.log,
        new Date(),
        req.body,
      ),
    });
  },
);

// POST /api/coaching/trials/:trialId/decline-proposal: cancelled; a paid trial is refunded in
// full (refund.status "pending" -> "refunded" when Razorpay confirms; "failed" -> admin refund)
trialRoutes.post(
  '/:trialId/decline-proposal',
  requireAuth(),
  validate({ params: trialIdParams }),
  async (req, res) => {
    sendSuccess(res, {
      trial: await trialsService.declineProposal(req.auth.uid, req.params.trialId, req.log),
    });
  },
);

// ---------------------------------------------------------------------------------------------
// Admin: registered on the /api/admin/coaching router (requireAdmin already applied)
// ---------------------------------------------------------------------------------------------

/**
 * Any coach's trial slots: /api/admin/coaches/:coachId/trial-slots...
 * @param {import('express').Router} router the /api/admin/coaches router
 */
export function registerTrialSlotAdminRoutes(router) {
  // GET /api/admin/coaches/:coachId/trial-ledger?from=&to=
  router.get(
    '/:coachId/trial-ledger',
    validate({ params: coachTrialParams, query: trialLedgerQuery }, firstIssue),
    async (req, res) => {
      sendSuccess(res, await trialsService.adminLedger(req.params.coachId, req.query));
    },
  );

  // PUT /api/admin/coaches/:coachId/trial-commission { trialCommissionPercent: 0-100 | null }
  router.put(
    '/:coachId/trial-commission',
    validate({ params: coachTrialParams, body: trialCommissionBody }, firstIssue),
    async (req, res) => {
      sendSuccess(
        res,
        await coachPayouts.setTrialCommission(
          req.params.coachId,
          req.body.trialCommissionPercent,
          req.auth.uid,
        ),
      );
    },
  );

  router.get('/:coachId/trial-slots', validate({ params: coachTrialParams }), async (req, res) => {
    sendSuccess(res, { slots: await adminTrialSlots.list(req.params.coachId) });
  });
  router.post(
    '/:coachId/trial-slots',
    validate({ params: coachTrialParams, body: trialSlotBody }, firstIssue),
    async (req, res) => {
      sendCreated(res, await adminTrialSlots.create(req.params.coachId, req.body));
    },
  );
  router.patch(
    '/:coachId/trial-slots/:slotId',
    validate({ params: coachSlotParams, body: trialSlotPatchBody }, firstIssue),
    async (req, res) => {
      sendSuccess(
        res,
        await adminTrialSlots.update(req.params.coachId, req.params.slotId, req.body),
      );
    },
  );
  router.delete(
    '/:coachId/trial-slots/:slotId',
    validate({ params: coachSlotParams }),
    async (req, res) => {
      sendSuccess(res, await adminTrialSlots.remove(req.params.coachId, req.params.slotId));
    },
  );
  router.post(
    '/:coachId/trial-slots/:slotId/cancel-date',
    validate({ params: coachSlotParams, body: cancelSlotDateBody }, firstIssue),
    async (req, res) => {
      sendSuccess(
        res,
        await adminTrialSlots.cancelDate(req.params.coachId, req.params.slotId, req.body, req.log),
      );
    },
  );
}

/** @param {import('express').Router} router the /api/admin/coaching router */
export function registerTrialAdminRoutes(router) {
  router.get('/trials', validate({ query: adminTrialsQuery }, firstIssue), async (req, res) => {
    sendSuccess(res, { trials: await trialsService.adminList(req.query) });
  });

  router.post(
    '/trials/:trialId/cancel',
    validate({ params: trialIdParams, body: reasonBody }, firstIssue),
    async (req, res) => {
      sendSuccess(res, {
        trial: await trialsService.adminCancel(req.params.trialId, req.body.reason, req.log),
      });
    },
  );

  router.post(
    '/trials/:trialId/refund',
    validate({ params: trialIdParams, body: adminRefundBody }, firstIssue),
    async (req, res) => {
      sendSuccess(res, {
        trial: await trialsService.adminRefund(req.params.trialId, req.body, req.auth.uid, req.log),
      });
    },
  );

  router.get('/trial-settings', async (_req, res) => {
    sendSuccess(res, { settings: await trialsService.getSettings() });
  });

  router.put(
    '/trial-settings',
    validate({ body: trialSettingsBody }, firstIssue),
    async (req, res) => {
      sendSuccess(res, { settings: await trialsService.updateSettings(req.body) });
    },
  );
}
