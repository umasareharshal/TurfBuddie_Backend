import { Router } from 'express';
import { z } from 'zod';

import { sendSuccess } from '#src/core/http/api-response.js';
import { appCheck } from '#src/middlewares/app-check.js';
import { requireAuth } from '#src/middlewares/auth.js';
import { ipRateLimit } from '#src/middlewares/rate-limit.js';
import { validate } from '#src/middlewares/validate.js';

import { paymentStatusService } from './payment-status.service.js';
import { webhookService } from './webhook.service.js';

// Apps poll every 2-3 s for up to a few minutes; several phones may share one IP.
const statusLimit = ipRateLimit({ windowMs: 60_000, limit: 120 });
const cancelLimit = ipRateLimit({ windowMs: 60_000, limit: 20 });

const paymentIdParams = z.object({ paymentId: z.string().trim().min(1).max(128) });

/**
 * Mounted at /api/payments: the payments platform, shared by every feature. Features create
 * payments in their own endpoints and return the checkout object:
 *   { paymentId, gateway, amountPaise, currency, expiresAt, checkout: { ...gateway params } }
 * The app opens the gateway's checkout with it, then polls GET /:paymentId. Payments are
 * completed only server side: by the gateway's webhook, or a status check with the gateway.
 */
export const paymentPlatformRoutes = Router();

// Gateway webhooks (server to server, signed by the gateway over the raw body). A failure
// answers 500 so the gateway retries; processing is idempotent.
paymentPlatformRoutes.post('/webhooks/:gateway', async (req, res) => {
  const result = await webhookService.handle(
    req.params.gateway,
    req.rawBody,
    (name) => req.get(name),
    req.log,
  );
  sendSuccess(res, result);
});

// GET /api/payments/:paymentId -> { payment, result }  (the payer or an admin). After the
// gateway's checkout closes, apps poll this until payment.status is final; there is no
// "verify" call: the webhook (or the status check behind this read) completes the payment.
paymentPlatformRoutes.get(
  '/:paymentId',
  appCheck(),
  statusLimit,
  requireAuth(),
  validate({ params: paymentIdParams }),
  async (req, res) => {
    sendSuccess(
      res,
      await paymentStatusService.getForViewer(req.params.paymentId, req.auth, { log: req.log }),
    );
  },
);

// POST /api/payments/:paymentId/cancel -> { payment, result }  (the payer or an admin). The app
// calls it when the gateway's checkout is closed without paying, so the seat / time / place it
// holds is released at once. Safe: the gateway is asked first, and a payment that went through
// is completed instead (see payment-status.service.js). 409 = still being paid: keep polling.
paymentPlatformRoutes.post(
  '/:paymentId/cancel',
  appCheck(),
  cancelLimit,
  requireAuth(),
  validate({ params: paymentIdParams }),
  async (req, res) => {
    sendSuccess(
      res,
      await paymentStatusService.cancelForViewer(req.params.paymentId, req.auth, { log: req.log }),
    );
  },
);
