import { Router } from 'express';

import { config } from '#src/config/index.js';
import { UnauthorizedError } from '#src/core/errors/index.js';
import { legacyErrors, legacyRoute } from '#src/core/http/legacy.js';
import { ipRateLimit } from '#src/middlewares/rate-limit.js';
import { stringsEqual } from '#src/modules/v1/v1-keys.js';

import { SUPPORTED_EVENTS, whatsappWebhookService } from './whatsapp-webhook.service.js';

/**
 * Shared-secret check: `x-webhook-secret` header (constant-time). The old app also read
 * `?secret=` from the URL; that is accepted while HELLOTICK_WEBHOOK_ACCEPT_QUERY_SECRET=true.
 * Without a configured secret (DEV only; production refuses to start) requests are accepted.
 */
function requireHellotickSecret() {
  return (req, _res, next) => {
    const { webhookSecret, acceptQuerySecret } = config.hellotick;
    if (!webhookSecret) {
      req.log.warn('HELLOTICK_WEBHOOK_SECRET is not set: accepting the webhook without a secret');
      return next();
    }
    const header = req.get('x-webhook-secret');
    const query =
      acceptQuerySecret && typeof req.query.secret === 'string' ? req.query.secret : null;
    if (header && stringsEqual(header, webhookSecret)) return next();
    if (query && stringsEqual(query, webhookSecret)) {
      req.log.warn(
        'HelloTick webhook secret sent in the URL; switch HelloTick to the x-webhook-secret header',
      );
      return next();
    }
    next(new UnauthorizedError('Invalid secret'));
  };
}

/** Mounted at /api/hellotick. Called by HelloTick (server to server), so no App Check. */
export const whatsappRoutes = Router();

whatsappRoutes.use(legacyErrors);

whatsappRoutes.get('/webhook', (_req, res) => {
  res.json({ status: 'ok', endpoint: 'hellotick-webhook', supportedEvents: SUPPORTED_EVENTS });
});

whatsappRoutes.post(
  '/webhook',
  ipRateLimit({ windowMs: 60_000, limit: 600 }),
  requireHellotickSecret(),
  legacyRoute(async (req, res) => {
    if (!req.body || typeof req.body.event !== 'string' || !req.body.event) {
      res.status(400).json({ error: "Missing 'event' field" });
      return;
    }
    res.json(await whatsappWebhookService.handle(req.body, req.log));
  }, 'Webhook handler failed'),
);
