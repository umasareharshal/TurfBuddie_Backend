import { Router } from 'express';

import { BadRequestError } from '#src/core/errors/index.js';
import { sendCreated, sendSuccess } from '#src/core/http/api-response.js';
import { appCheck } from '#src/middlewares/app-check.js';
import { requireAuth, requireRole } from '#src/middlewares/auth.js';
import { ipRateLimit } from '#src/middlewares/rate-limit.js';
import { validate } from '#src/middlewares/validate.js';

import { coachLedgerService } from './coach-ledger.service.js';
import { coachPayouts } from './coach-payouts.js';
import { coachesRepository } from './coaches.repository.js';
import { enrollmentViews, enrollmentsService } from './enrollments.service.js';
import {
  adminCancelBody,
  adminEnrollmentsQuery,
  adminPaymentsQuery,
  adminPlanParams,
  attendanceBody,
  coachIdOnlyParams,
  coachPlanParams,
  commissionBody,
  createPlanBody,
  enrollBody,
  enrollmentIdParams,
  leaveBody,
  makeupBody,
  missedBody,
  offlinePayoutBody,
  planIdParams,
  planPaymentIdParams,
  planSettingsBody,
  renewBody,
  retryRefundBody,
  sessionIdParams,
  sessionsQuery,
  studentsQuery,
  updatePlanBody,
} from './plans.schema.js';
import { plansService } from './plans.service.js';
import { sessionsService } from './sessions.service.js';
import { coachLedgerQuery } from './trials.schema.js';

const firstIssue = { firstIssueMessage: true };
const buyLimit = ipRateLimit({ windowMs: 60_000, limit: 20 });

async function ownCoachId(uid) {
  const coach = await coachesRepository.findByUid(uid);
  if (!coach) throw new BadRequestError('No coach profile for this account');
  return coach.id;
}

// ---------------------------------------------------------------------------------------------
// /api/coaches/... (mounted before the coach profile routes)
// ---------------------------------------------------------------------------------------------

export const coachPlanRoutes = Router();

coachPlanRoutes.use(appCheck());

// GET /api/coaches/me/plans (coach): own plans with students and what the coach receives
coachPlanRoutes.get('/me/plans', requireRole('coach'), async (req, res) => {
  sendSuccess(res, await plansService.listOwn(req.auth.uid));
});

// POST /api/coaches/me/plans (coach)
coachPlanRoutes.post(
  '/me/plans',
  requireRole('coach'),
  validate({ body: createPlanBody }, firstIssue),
  async (req, res) => {
    sendCreated(res, { plan: await plansService.createOwn(req.auth.uid, req.body) });
  },
);

// PATCH /api/coaches/me/plans/:planId (coach)
coachPlanRoutes.patch(
  '/me/plans/:planId',
  requireRole('coach'),
  validate({ params: planIdParams, body: updatePlanBody }, firstIssue),
  async (req, res) => {
    sendSuccess(res, {
      plan: await plansService.updateOwn(req.auth.uid, req.params.planId, req.body),
    });
  },
);

// GET /api/coaches/me/students?status=active|ended (coach)
coachPlanRoutes.get(
  '/me/students',
  requireRole('coach'),
  validate({ query: studentsQuery }, firstIssue),
  async (req, res) => {
    sendSuccess(res, {
      students: await enrollmentsService.listForCoach(req.auth.uid, req.query.status),
    });
  },
);

// GET /api/coaches/me/payout (coach): the commission TurfBuddie keeps (coaches are paid by hand)
coachPlanRoutes.get('/me/payout', requireRole('coach'), async (req, res) => {
  sendSuccess(res, await coachPayouts.finance(await ownCoachId(req.auth.uid)));
});

// GET /api/coaches/me/ledger?groupBy=day|month&type=all|trial|plan&from=&to=&limit=&cursor=
// (coach): trials and plan payments by India day / month with earnings, plus the profile.
// Completes /me/trial-ledger (trials only) and /me/payout (commission settings).
coachPlanRoutes.get(
  '/me/ledger',
  requireRole('coach'),
  validate({ query: coachLedgerQuery }, firstIssue),
  async (req, res) => {
    const { page, ...ledger } = await coachLedgerService.forCoach(req.auth.uid, req.query);
    sendSuccess(res, ledger, 200, page);
  },
);

// GET /api/coaches/me/sessions?from=&to= (coach): sessions with students and attendance
coachPlanRoutes.get(
  '/me/sessions',
  requireRole('coach'),
  validate({ query: sessionsQuery }, firstIssue),
  async (req, res) => {
    sendSuccess(res, { sessions: await sessionsService.listForCoach(req.auth.uid, req.query) });
  },
);

// POST /api/coaches/me/sessions/:sessionId/attendance { attendance: [{ enrollmentId, status }] }
coachPlanRoutes.post(
  '/me/sessions/:sessionId/attendance',
  requireRole('coach'),
  validate({ params: sessionIdParams, body: attendanceBody }, firstIssue),
  async (req, res) => {
    sendSuccess(res, {
      session: await sessionsService.markAttendance(
        req.auth.uid,
        req.params.sessionId,
        req.body.attendance,
      ),
    });
  },
);

// POST /api/coaches/me/sessions/:sessionId/missed { reason? }: the coach can't take it
coachPlanRoutes.post(
  '/me/sessions/:sessionId/missed',
  requireRole('coach'),
  validate({ params: sessionIdParams, body: missedBody }, firstIssue),
  async (req, res) => {
    sendSuccess(res, {
      session: await sessionsService.markMissed(
        req.auth.uid,
        req.params.sessionId,
        req.body.reason,
        req.log,
      ),
    });
  },
);

// POST /api/coaches/me/leave { from, to, reason? }: every session in the range is missed
coachPlanRoutes.post(
  '/me/leave',
  requireRole('coach'),
  validate({ body: leaveBody }, firstIssue),
  async (req, res) => {
    sendSuccess(res, await sessionsService.leave(req.auth.uid, req.body, req.log));
  },
);

// POST /api/coaches/me/makeups { makeupFor, date, start }: schedule a make-up session
coachPlanRoutes.post(
  '/me/makeups',
  requireRole('coach'),
  validate({ body: makeupBody }, firstIssue),
  async (req, res) => {
    sendCreated(res, {
      session: await sessionsService.scheduleMakeup(req.auth.uid, req.body, req.log),
    });
  },
);

// POST /api/coaches/me/makeups/:sessionId/cancel
coachPlanRoutes.post(
  '/me/makeups/:sessionId/cancel',
  requireRole('coach'),
  validate({ params: sessionIdParams }),
  async (req, res) => {
    sendSuccess(res, {
      session: await sessionsService.cancelMakeup(req.auth.uid, req.params.sessionId),
    });
  },
);

// GET /api/coaches/:coachId/plans (public): active plans, prices incl. platform fee, seats left
coachPlanRoutes.get(
  '/:coachId/plans',
  validate({ params: coachIdOnlyParams }),
  async (req, res) => {
    sendSuccess(res, await plansService.listPublic(req.params.coachId));
  },
);

// GET /api/coaches/:coachId/plans/:planId/slots (public): free weekly slots (one-to-one plans)
coachPlanRoutes.get(
  '/:coachId/plans/:planId/slots',
  validate({ params: coachPlanParams }),
  async (req, res) => {
    sendSuccess(res, await plansService.weeklySlots(req.params.coachId, req.params.planId));
  },
);

// POST /api/coaches/:coachId/plans/:planId/enroll (logged in): buy a plan -> Razorpay order
coachPlanRoutes.post(
  '/:coachId/plans/:planId/enroll',
  buyLimit,
  requireAuth(),
  validate({ params: coachPlanParams, body: enrollBody }, firstIssue),
  async (req, res) => {
    sendCreated(
      res,
      await enrollmentsService.enroll(
        req.auth,
        req.params.coachId,
        req.params.planId,
        req.body,
        req.log,
      ),
    );
  },
);

// ---------------------------------------------------------------------------------------------
// /api/coaching/enrollments (the customer's plans; the app polls GET /api/payments/:id after checkout)
// ---------------------------------------------------------------------------------------------

export const enrollmentRoutes = Router();

enrollmentRoutes.use(appCheck(), requireAuth());

enrollmentRoutes.get('/', async (req, res) => {
  sendSuccess(res, { enrollments: await enrollmentsService.listMine(req.auth.uid) });
});

enrollmentRoutes.get(
  '/:enrollmentId',
  validate({ params: enrollmentIdParams }),
  async (req, res) => {
    sendSuccess(res, {
      enrollment: await enrollmentsService.getMine(req.auth.uid, req.params.enrollmentId),
    });
  },
);

// POST /api/coaching/enrollments/:enrollmentId/renew { months } -> Razorpay order
enrollmentRoutes.post(
  '/:enrollmentId/renew',
  buyLimit,
  validate({ params: enrollmentIdParams, body: renewBody }, firstIssue),
  async (req, res) => {
    sendCreated(
      res,
      await enrollmentsService.renew(req.auth.uid, req.params.enrollmentId, req.body, req.log),
    );
  },
);

// GET /api/coaching/enrollments/:enrollmentId/sessions: attendance, missed and make-up sessions
enrollmentRoutes.get(
  '/:enrollmentId/sessions',
  validate({ params: enrollmentIdParams }),
  async (req, res) => {
    sendSuccess(res, await enrollmentsService.sessionsOf(req.auth.uid, req.params.enrollmentId));
  },
);

// GET /api/coaching/enrollments/:enrollmentId/cancel-preview: refund if cancelled now
enrollmentRoutes.get(
  '/:enrollmentId/cancel-preview',
  validate({ params: enrollmentIdParams }),
  async (req, res) => {
    sendSuccess(res, {
      preview: await enrollmentsService.cancelPreview(req.auth.uid, req.params.enrollmentId),
    });
  },
);

// POST /api/coaching/enrollments/:enrollmentId/cancel: before payment, or an active plan
enrollmentRoutes.post(
  '/:enrollmentId/cancel',
  validate({ params: enrollmentIdParams }),
  async (req, res) => {
    sendSuccess(res, {
      enrollment: await enrollmentsService.cancel(req.auth.uid, req.params.enrollmentId, req.log),
    });
  },
);

// ---------------------------------------------------------------------------------------------
// Admin: registered on /api/admin/coaches and /api/admin/coaching (requireAdmin applied there)
// ---------------------------------------------------------------------------------------------

/**
 * @param {import('express').Router} coachAdmin the /api/admin/coaches router
 * @param {import('express').Router} coachingAdmin the /api/admin/coaching router
 */
export function registerPlanAdminRoutes(coachAdmin, coachingAdmin) {
  // GET /api/admin/coaches/:coachId/ledger (same query as GET /api/coaches/me/ledger)
  coachAdmin.get(
    '/:coachId/ledger',
    validate({ params: coachIdOnlyParams, query: coachLedgerQuery }, firstIssue),
    async (req, res) => {
      const { page, ...ledger } = await coachLedgerService.forAdmin(req.params.coachId, req.query);
      sendSuccess(res, ledger, 200, page);
    },
  );

  coachAdmin.get('/:coachId/plans', validate({ params: coachIdOnlyParams }), async (req, res) => {
    sendSuccess(res, await plansService.listForCoach(req.params.coachId));
  });

  coachAdmin.post(
    '/:coachId/plans',
    validate({ params: coachIdOnlyParams, body: createPlanBody }, firstIssue),
    async (req, res) => {
      sendCreated(res, {
        plan: await plansService.createForCoach(req.params.coachId, req.body, req.auth.uid),
      });
    },
  );

  coachAdmin.patch(
    '/:coachId/plans/:planId',
    validate({ params: adminPlanParams, body: updatePlanBody }, firstIssue),
    async (req, res) => {
      sendSuccess(res, {
        plan: await plansService.updateForCoach(req.params.coachId, req.params.planId, req.body),
      });
    },
  );

  // GET /api/admin/coaches/:coachId/finance: commission
  coachAdmin.get('/:coachId/finance', validate({ params: coachIdOnlyParams }), async (req, res) => {
    sendSuccess(res, await coachPayouts.finance(req.params.coachId));
  });

  coachAdmin.put(
    '/:coachId/commission',
    validate({ params: coachIdOnlyParams, body: commissionBody }, firstIssue),
    async (req, res) => {
      sendSuccess(
        res,
        await coachPayouts.setCommission(
          req.params.coachId,
          req.body.commissionPerStudentMonth,
          req.auth.uid,
        ),
      );
    },
  );

  coachingAdmin.get(
    '/enrollments',
    validate({ query: adminEnrollmentsQuery }, firstIssue),
    async (req, res) => {
      sendSuccess(res, { enrollments: await enrollmentsService.adminList(req.query) });
    },
  );

  coachingAdmin.get(
    '/enrollments/:enrollmentId',
    validate({ params: enrollmentIdParams }),
    async (req, res) => {
      sendSuccess(res, { enrollment: await enrollmentsService.adminGet(req.params.enrollmentId) });
    },
  );

  coachingAdmin.get(
    '/plan-payments',
    validate({ query: adminPaymentsQuery }, firstIssue),
    async (req, res) => {
      sendSuccess(res, { payments: await enrollmentsService.adminPayments(req.query) });
    },
  );

  // POST /api/admin/coaching/plan-payments/:planPaymentId/paid-offline { note }: the admin paid
  // the coach's share by hand
  coachingAdmin.post(
    '/plan-payments/:planPaymentId/paid-offline',
    validate({ params: planPaymentIdParams, body: offlinePayoutBody }, firstIssue),
    async (req, res) => {
      const payment = await coachPayouts.markPaidOffline(
        req.params.planPaymentId,
        req.body.note,
        req.auth.uid,
      );
      sendSuccess(res, { payment: enrollmentViews.payment(payment) });
    },
  );

  // POST /api/admin/coaching/enrollments/:enrollmentId/cancel { reason, refundAmount? }
  coachingAdmin.post(
    '/enrollments/:enrollmentId/cancel',
    validate({ params: enrollmentIdParams, body: adminCancelBody }, firstIssue),
    async (req, res) => {
      sendSuccess(res, {
        enrollment: await enrollmentsService.adminCancel(
          req.params.enrollmentId,
          req.body,
          req.log,
        ),
      });
    },
  );

  coachingAdmin.get(
    '/enrollments/:enrollmentId/sessions',
    validate({ params: enrollmentIdParams }),
    async (req, res) => {
      sendSuccess(res, await enrollmentsService.adminSessionsOf(req.params.enrollmentId));
    },
  );

  // POST /api/admin/coaching/plan-payments/:planPaymentId/refund { offline? }: retry a failed refund
  coachingAdmin.post(
    '/plan-payments/:planPaymentId/refund',
    validate({ params: planPaymentIdParams, body: retryRefundBody }, firstIssue),
    async (req, res) => {
      sendSuccess(res, {
        payment: await enrollmentsService.adminRetryRefund(
          req.params.planPaymentId,
          req.body,
          req.log,
        ),
      });
    },
  );

  coachingAdmin.get('/plan-settings', async (_req, res) => {
    sendSuccess(res, { settings: await enrollmentsService.getSettings() });
  });

  coachingAdmin.put(
    '/plan-settings',
    validate({ body: planSettingsBody }, firstIssue),
    async (req, res) => {
      sendSuccess(res, { settings: await enrollmentsService.updateSettings(req.body) });
    },
  );
}
