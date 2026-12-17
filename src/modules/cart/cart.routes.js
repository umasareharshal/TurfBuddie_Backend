import { Router } from 'express';

import { sendNoContent, sendSuccess } from '#src/core/http/api-response.js';
import { appCheck } from '#src/middlewares/app-check.js';
import { requireAuth } from '#src/middlewares/auth.js';
import { ipRateLimit } from '#src/middlewares/rate-limit.js';
import { validate } from '#src/middlewares/validate.js';
import { orderExpiry } from '#src/modules/orders/order-expiry.js';

import { addToCartBody, updateCartBody } from './cart.schema.js';
import { cartService } from './cart.service.js';

/** Mounted at /api/cart. The caller's own cart (Bearer token); standard response format. */
export const cartRoutes = Router();

cartRoutes.use(appCheck(), ipRateLimit({ windowMs: 60_000, limit: 60 }), requireAuth());

// GET /api/cart -> { success, data: { cart | null, expired?, message? } }
cartRoutes.get('/', async (req, res) => {
  orderExpiry.sweepSoon({ userUid: req.auth.uid }, req.log); // lazy expiry of unpaid orders
  sendSuccess(res, await cartService.get(req.auth.uid));
});

// POST /api/cart (add to cart; replaces the current cart) -> { success, data: { cart } }
cartRoutes.post(
  '/',
  validate({ body: addToCartBody }, { firstIssueMessage: true }),
  async (req, res) => {
    sendSuccess(res, { cart: await cartService.add(req.auth.uid, req.body) });
  },
);

// PATCH /api/cart { couponCode?, pointsToUse?, redeemPoints? } -> { success, data: { cart } }
cartRoutes.patch(
  '/',
  validate({ body: updateCartBody }, { firstIssueMessage: true }),
  async (req, res) => {
    sendSuccess(res, { cart: await cartService.update(req.auth.uid, req.body) });
  },
);

// DELETE /api/cart -> 204
cartRoutes.delete('/', async (req, res) => {
  await cartService.clear(req.auth.uid);
  sendNoContent(res);
});
