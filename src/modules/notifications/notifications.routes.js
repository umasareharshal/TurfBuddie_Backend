import { Router } from 'express';

import { config } from '#src/config/index.js';
import { sendCreated, sendSuccess } from '#src/core/http/api-response.js';
import { appCheck } from '#src/middlewares/app-check.js';
import { requireAuth } from '#src/middlewares/auth.js';
import { ipRateLimit } from '#src/middlewares/rate-limit.js';
import { validate } from '#src/middlewares/validate.js';

import { inboxService } from './inbox.service.js';
import {
  listNotificationsQuery,
  markAllReadBody,
  markReadBody,
  notificationIdParams,
  registerPushTokenBody,
  unregisterPushTokenBody,
} from './notifications.schema.js';
import { pushProvider } from './providers/push.provider.js';
import { pushTokensRepository } from './push-tokens.repository.js';

const firstIssue = { firstIssueMessage: true };

/**
 * Mounted at /api/notifications. Every route needs a logged-in user (player, owner or coach).
 *   POST   /push-tokens        register this device for push notifications (after login, and
 *                              whenever FCM gives the app a new token)
 *   DELETE /push-tokens        stop pushing to this device (logout)
 *   POST   /push-tokens/test   send a test push to every device of the caller
 *
 * The caller's notification list (every push they were sent, stored by push.provider.js):
 *   GET    /                         ?limit=&cursor=&unread=true&role=  newest first
 *   GET    /unread-count             { unreadCount }
 *   POST   /read-all                 { role? }  mark every unread one read
 *   PATCH  /:notificationId/read     { read?: true | false }
 *   DELETE /:notificationId
 */
export const notificationRoutes = Router();

notificationRoutes.use(appCheck(), requireAuth());

notificationRoutes.post(
  '/push-tokens',
  ipRateLimit({ windowMs: 60_000, limit: 30 }),
  validate({ body: registerPushTokenBody }, firstIssue),
  async (req, res) => {
    const { moved } = await pushTokensRepository.register(
      { uid: req.auth.uid, ...req.body, app: req.body.app ?? null },
      { maxDevices: config.notifications.push.maxDevicesPerUser },
    );
    if (moved) req.log?.info('Push token moved to another account (new login on the device)');
    sendCreated(res, { registered: true });
  },
);

notificationRoutes.delete(
  '/push-tokens',
  validate({ body: unregisterPushTokenBody }, firstIssue),
  async (req, res) => {
    sendSuccess(res, {
      removed: await pushTokensRepository.unregister(req.auth.uid, req.body.token),
    });
  },
);

notificationRoutes.post(
  '/push-tokens/test',
  ipRateLimit({ windowMs: 60_000, limit: 5 }),
  async (req, res) => {
    const kind = req.auth.role === 'owner' ? 'owner' : 'user';
    const result = await pushProvider.send({
      to: { uid: req.auth.uid, kind },
      title: 'TurfBuddie notifications are on ✅',
      body: 'This is a test notification.',
      data: { screen: 'home' },
      event: 'test',
      log: req.log,
    });
    sendSuccess(res, {
      status: result.status,
      ...(result.reason && { reason: result.reason }),
      ...(result.error && { error: result.error }),
      devices: result.devices ?? 0,
      dryRun: Boolean(result.dryRun),
    });
  },
);

// ---- the caller's notification list ----------------------------------------------------------

notificationRoutes.get(
  '/',
  validate({ query: listNotificationsQuery }, firstIssue),
  async (req, res) => {
    const { notifications, meta } = await inboxService.list(req.auth.uid, req.query);
    sendSuccess(res, { notifications }, 200, meta);
  },
);

notificationRoutes.get('/unread-count', async (req, res) => {
  sendSuccess(res, await inboxService.unreadCount(req.auth.uid));
});

notificationRoutes.post(
  '/read-all',
  validate({ body: markAllReadBody }, firstIssue),
  async (req, res) => {
    sendSuccess(res, await inboxService.markAllRead(req.auth.uid, req.body));
  },
);

notificationRoutes.patch(
  '/:notificationId/read',
  validate({ params: notificationIdParams, body: markReadBody }, firstIssue),
  async (req, res) => {
    sendSuccess(
      res,
      await inboxService.setRead(req.auth.uid, req.params.notificationId, req.body.read),
    );
  },
);

// After DELETE /push-tokens (declared above), so that path is never taken for an id.
notificationRoutes.delete(
  '/:notificationId',
  validate({ params: notificationIdParams }),
  async (req, res) => {
    sendSuccess(res, await inboxService.remove(req.auth.uid, req.params.notificationId));
  },
);
