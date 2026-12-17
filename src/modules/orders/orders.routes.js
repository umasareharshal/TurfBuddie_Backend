import { Router } from 'express';

import { sendCreated, sendSuccess } from '#src/core/http/api-response.js';
import { appCheck } from '#src/middlewares/app-check.js';
import { optionalAuth, requireAdmin, requireAuth } from '#src/middlewares/auth.js';
import { ipRateLimit } from '#src/middlewares/rate-limit.js';
import { validate } from '#src/middlewares/validate.js';

import {
  cancelOrderBody,
  createGroupBody,
  createOrderBody,
  groupParams,
  orderParams,
  refundListQuery,
  splitGroupParams,
} from './orders.schema.js';
import { ordersService } from './orders.service.js';

/**
 * Mounted at /api/orders. Standard response format ({ success, data }). There is no verify
 * call: Razorpay webhooks complete the payments (POST /api/payment/webhook or
 * /api/payments/webhooks/razorpay) and the app polls GET /api/orders/:orderId, which asks
 * Razorpay itself while the order is unpaid. Checkout closed or failed -> POST /:orderId/cancel.
 */
export const orderRoutes = Router();

orderRoutes.use(appCheck(), ipRateLimit({ windowMs: 60_000, limit: 30 }));

// POST /api/orders (from the caller's cart) -> 201 { order, checkout }
orderRoutes.post(
  '/',
  requireAuth(),
  validate({ body: createOrderBody }, { firstIssueMessage: true }),
  async (req, res) => {
    sendCreated(res, await ordersService.create(req.auth.uid, req.body, req.log));
  },
);

// GET /api/orders -> { orders } (paid orders only; ?includeUnpaid=true adds unpaid checkouts)
orderRoutes.get('/', requireAuth(), async (req, res) => {
  const includeUnpaid = req.query.includeUnpaid === 'true';
  sendSuccess(res, { orders: await ordersService.list(req.auth.uid, req.log, { includeUnpaid }) });
});

// ---- Group bookings: one Razorpay Payment Link per member, all or nothing in 30 minutes ----

// POST /api/orders/group -> 201 { order, groupBooking } (links in groupBooking.members[].paymentLink)
orderRoutes.post(
  '/group',
  requireAuth(),
  validate({ body: createGroupBody }, { firstIssueMessage: true }),
  async (req, res) => {
    sendCreated(res, await ordersService.createGroup(req.auth.uid, req.body, req.log));
  },
);

// GET /api/orders/group/:groupBookingId/status -> { groupBookingId, totalAmount, paidAmount,
// pendingAmount, members[{ name, amount, paymentStatus, refundStatus }], bookingStatus, ... }
// No contact details, so any member can be shown it (the group id is not guessable).
orderRoutes.get(
  '/group/:groupBookingId/status',
  validate({ params: groupParams }),
  async (req, res) => {
    sendSuccess(res, await ordersService.groupStatus(req.params.groupBookingId, req.log));
  },
);

// GET /api/orders/group/:groupBookingId/refunds (organizer / admin) -> refund per member
orderRoutes.get(
  '/group/:groupBookingId/refunds',
  requireAuth(),
  validate({ params: groupParams }),
  async (req, res) => {
    sendSuccess(
      res,
      await ordersService.groupRefunds(req.params.groupBookingId, req.auth, req.log),
    );
  },
);

// POST /api/orders/group/:groupBookingId/cancel { reason? } (organizer / admin)
orderRoutes.post(
  '/group/:groupBookingId/cancel',
  requireAuth(),
  validate({ params: groupParams, body: cancelOrderBody }),
  async (req, res) => {
    sendSuccess(
      res,
      await ordersService.cancelGroup(req.params.groupBookingId, req.auth, req.body ?? {}, req.log),
    );
  },
);

// GET /api/orders/group/:groupBookingId (organizer / admin) -> members, links, payments, refunds
orderRoutes.get(
  '/group/:groupBookingId',
  requireAuth(),
  validate({ params: groupParams }),
  async (req, res) => {
    sendSuccess(res, {
      groupBooking: await ordersService.groupDetails(req.params.groupBookingId, req.auth, req.log),
    });
  },
);

// ---- Admin: refunds that are not complete (retries used up = needsAttention) ----

// GET /api/orders/admin/refunds[?attention=true]
orderRoutes.get(
  '/admin/refunds',
  requireAdmin(),
  validate({ query: refundListQuery }),
  async (req, res) => {
    sendSuccess(
      res,
      await ordersService.refundsNeedingAction({ attentionOnly: req.query.attention === 'true' }),
    );
  },
);

// POST /api/orders/admin/refunds/:orderId/retry -> request again + check with Razorpay now
orderRoutes.post(
  '/admin/refunds/:orderId/retry',
  requireAdmin(),
  validate({ params: orderParams }),
  async (req, res) => {
    sendSuccess(res, await ordersService.retryRefunds(req.params.orderId, req.log));
  },
);

// GET /api/orders/split/:splitGroupId (public pay page; contacts only for participants)
orderRoutes.get(
  '/split/:splitGroupId',
  optionalAuth(),
  validate({ params: splitGroupParams }),
  async (req, res) => {
    sendSuccess(res, await ordersService.getSplitGroup(req.params.splitGroupId, req.auth, req.log));
  },
);

// GET /api/orders/:orderId -> { order } (poll after Checkout until the status is final)
orderRoutes.get('/:orderId', requireAuth(), validate({ params: orderParams }), async (req, res) => {
  sendSuccess(res, { order: await ordersService.get(req.params.orderId, req.auth, req.log) });
});

const cancel = async (req, res) => {
  sendSuccess(
    res,
    await ordersService.cancel(req.params.orderId, req.auth, req.body ?? {}, req.log),
  );
};

// DELETE /api/orders/:orderId (or POST /:orderId/cancel) { reason? } -> { result, order }
// Unpaid FULL: Razorpay is asked first (paid -> result "confirmed"; authorizing -> 409;
// Razorpay down -> 502).
orderRoutes.delete(
  '/:orderId',
  requireAuth(),
  validate({ params: orderParams, body: cancelOrderBody }),
  cancel,
);
orderRoutes.post(
  '/:orderId/cancel',
  requireAuth(),
  validate({ params: orderParams, body: cancelOrderBody }),
  cancel,
);
