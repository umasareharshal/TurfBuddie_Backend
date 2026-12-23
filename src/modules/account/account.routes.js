import { Router } from 'express';
import { z } from 'zod';

import { sendCreated, sendSuccess } from '#src/core/http/api-response.js';
import { appCheck } from '#src/middlewares/app-check.js';
import { requireAdmin, requireAuth } from '#src/middlewares/auth.js';
import { ipRateLimit } from '#src/middlewares/rate-limit.js';
import { validate } from '#src/middlewares/validate.js';

import { DELETION_STATUS, accountDeletionService } from './account-deletion.service.js';

const firstIssue = { firstIssueMessage: true };
const blank = (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v);

const requestBody = z
  .object({ reason: z.preprocess(blank, z.string().trim().max(500).optional()) })
  .strict();

const listQuery = z.object({
  status: z.preprocess(blank, z.enum(Object.values(DELETION_STATUS)).optional()),
  limit: z.preprocess(blank, z.coerce.number().int().min(1).max(100).default(20)),
  cursor: z.preprocess(blank, z.coerce.number().int().min(0).default(0)),
});

const decideBody = z
  .object({
    status: z.enum(
      [DELETION_STATUS.APPROVED, DELETION_STATUS.REJECTED, DELETION_STATUS.COMPLETED],
      {
        error: 'status must be approved, rejected or completed',
      },
    ),
    note: z.preprocess(blank, z.string().trim().max(500).optional()),
  })
  .strict();

const uidParams = z.object({ uid: z.string().trim().min(1).max(128) });

/**
 * Mounted at /api/account (any logged-in account: player, owner, coach).
 *   GET    /deletion-request   the caller's request (null when none)
 *   POST   /deletion-request   { reason? }  ask for the account to be deleted
 *   DELETE /deletion-request   withdraw a pending request
 */
export const accountRoutes = Router();

accountRoutes.use(appCheck(), requireAuth());

accountRoutes.get('/deletion-request', async (req, res) => {
  sendSuccess(res, await accountDeletionService.mine(req.auth));
});

accountRoutes.post(
  '/deletion-request',
  ipRateLimit({ windowMs: 60 * 60_000, limit: 10 }),
  validate({ body: requestBody }, firstIssue),
  async (req, res) => {
    sendCreated(res, await accountDeletionService.request(req.auth, req.body, req.log));
  },
);

accountRoutes.delete('/deletion-request', async (req, res) => {
  sendSuccess(res, await accountDeletionService.cancel(req.auth, req.log));
});

/**
 * Mounted at /api/admin/account-deletions (admin).
 *   GET   /?status=&limit=&cursor=   requests, newest first
 *   PATCH /:uid  { status: approved | rejected | completed, note? }
 */
export const accountDeletionAdminRoutes = Router();

accountDeletionAdminRoutes.use(appCheck(), requireAdmin());

accountDeletionAdminRoutes.get(
  '/',
  validate({ query: listQuery }, firstIssue),
  async (req, res) => {
    const { requests, meta } = await accountDeletionService.list(req.query);
    sendSuccess(res, { requests }, 200, meta);
  },
);

accountDeletionAdminRoutes.patch(
  '/:uid',
  validate({ params: uidParams, body: decideBody }, firstIssue),
  async (req, res) => {
    sendSuccess(
      res,
      await accountDeletionService.decide(req.auth.uid, req.params.uid, req.body, req.log),
    );
  },
);
