import { Router } from 'express';

import { legacyErrors, legacyRoute } from '#src/core/http/legacy.js';

import { webhookService } from './webhook.service.js';

/**
 * Mounted at /api/payment. Only the Razorpay webhook is left here: it is the URL configured
 * in the Razorpay dashboard. Turf bookings are paid through the Orders API (/api/orders);
 * the old checkout (create-order / verify / cancel / status) and /api/split-payment were
 * retired.
 */
export const paymentRoutes = Router();

paymentRoutes.use(legacyErrors);

// Razorpay webhook (server to server). Same handling as POST /api/payments/webhooks/razorpay:
// signature, event dedupe, then the payments platform or the feature handlers. A failure
// answers 500 so Razorpay retries.
paymentRoutes.post(
  '/webhook',
  legacyRoute(async (req, res) => {
    await webhookService.handle('razorpay', req.rawBody, (name) => req.get(name), req.log);
    res.json({ status: 'event_received' });
  }, 'Webhook handler failed'),
);
