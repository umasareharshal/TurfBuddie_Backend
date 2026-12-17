import { Router } from 'express';

import { config } from '#src/config/index.js';
import { sendCreated, sendSuccess } from '#src/core/http/api-response.js';
import { appCheck } from '#src/middlewares/app-check.js';
import { requireAuth } from '#src/middlewares/auth.js';
import { ipRateLimit } from '#src/middlewares/rate-limit.js';
import { validate } from '#src/middlewares/validate.js';

import { registerPushTokenBody, unregisterPushTokenBody } from './notifications.schema.js';
import { pushProvider } from './providers/push.provider.js';
import { pushTokensRepository } from './push-tokens.repository.js';

const firstIssue = { firstIssueMessage: true };

/**
 * Mounted at /api/notifications. Every route needs a logged-in user (player, owner or coach).
 *   POST   /push-tokens        register this device for push notifications (after login, and
 *                              whenever FCM gives the app a new token)
 *   DELETE /push-tokens        stop pushing to this device (logout)
 *   POST   /push-tokens/test   send a test push to every device of the caller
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
