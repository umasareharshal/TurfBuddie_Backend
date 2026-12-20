import { Router } from 'express';

import { sendCreated, sendSuccess } from '#src/core/http/api-response.js';
import { appCheck } from '#src/middlewares/app-check.js';
import { requireAdmin, requireAuth } from '#src/middlewares/auth.js';
import { ipRateLimit } from '#src/middlewares/rate-limit.js';
import { validate } from '#src/middlewares/validate.js';

import { accountDeletionService } from './account-deletion.service.js';
import {
  accountUidParams,
  deletionRequestBody,
  deletionRequestsQuery,
  processRequestBody,
  reactivateBody,
  rejectRequestBody,
  requestIdParams,
} from './account.schema.js';

const firstIssue = { firstIssueMessage: true };

// ---------------------------------------------------------------------------------------------
// /api/account (any logged-in player or coach): their own account
// ---------------------------------------------------------------------------------------------

export const accountRoutes = Router();

accountRoutes.use(appCheck());

// POST /api/account/deletion-request { reason? } -> 201 { request } (200 when one is pending)
accountRoutes.post(
  '/deletion-request',
  ipRateLimit({ windowMs: 60_000, limit: 10 }),
  requireAuth(),
  validate({ body: deletionRequestBody }, firstIssue),
  async (req, res) => {
    const { created, request } = await accountDeletionService.request(req.auth, req.body, req.log);
    if (created) sendCreated(res, { request });
    else sendSuccess(res, { request });
  },
);

// GET /api/account/deletion-request -> { request | null } (the latest one)
accountRoutes.get('/deletion-request', requireAuth(), async (req, res) => {
  sendSuccess(res, { request: await accountDeletionService.getOwn(req.auth.uid) });
});

// POST /api/account/deletion-request/cancel -> { request } (withdraws the pending one)
accountRoutes.post('/deletion-request/cancel', requireAuth(), async (req, res) => {
  sendSuccess(res, { request: await accountDeletionService.cancelOwn(req.auth.uid, req.log) });
});

// ---------------------------------------------------------------------------------------------
// /api/admin/accounts (admin)
// ---------------------------------------------------------------------------------------------

export const adminAccountRoutes = Router();

adminAccountRoutes.use(appCheck(), requireAdmin());

// GET /api/admin/accounts/deletion-requests?status=pending|processed|rejected|cancelled
adminAccountRoutes.get(
  '/deletion-requests',
  validate({ query: deletionRequestsQuery }, firstIssue),
  async (req, res) => {
    const requests = await accountDeletionService.adminList(req.query.status);
    sendSuccess(res, { requests }, 200, { count: requests.length });
  },
);

// GET /api/admin/accounts/deletion-requests/:requestId
adminAccountRoutes.get(
  '/deletion-requests/:requestId',
  validate({ params: requestIdParams }),
  async (req, res) => {
    sendSuccess(res, { request: await accountDeletionService.adminGet(req.params.requestId) });
  },
);

// POST /api/admin/accounts/deletion-requests/:requestId/process { note? }: deactivates the account
adminAccountRoutes.post(
  '/deletion-requests/:requestId/process',
  validate({ params: requestIdParams, body: processRequestBody }, firstIssue),
  async (req, res) => {
    sendSuccess(
      res,
      await accountDeletionService.process(req.params.requestId, req.auth.uid, req.body, req.log),
    );
  },
);

// POST /api/admin/accounts/deletion-requests/:requestId/reject { note }: keeps the account
adminAccountRoutes.post(
  '/deletion-requests/:requestId/reject',
  validate({ params: requestIdParams, body: rejectRequestBody }, firstIssue),
  async (req, res) => {
    sendSuccess(res, {
      request: await accountDeletionService.reject(
        req.params.requestId,
        req.auth.uid,
        req.body,
        req.log,
      ),
    });
  },
);

// POST /api/admin/accounts/:uid/reactivate { note? }: undoes a deactivation
adminAccountRoutes.post(
  '/:uid/reactivate',
  validate({ params: accountUidParams, body: reactivateBody }, firstIssue),
  async (req, res) => {
    sendSuccess(
      res,
      await accountDeletionService.reactivate(req.params.uid, req.auth.uid, req.body, req.log),
    );
  },
);
