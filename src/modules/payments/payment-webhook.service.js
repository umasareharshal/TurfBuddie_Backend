/**
 * Razorpay events about payments that have no `payments` document (webhook.service.js sends
 * them here). For turf orders this is how a payment completes: there is no verify call.
 *
 * Orders API (`notes.kind = "order"`, or found by Razorpay order id): payment.authorized,
 * payment.captured, payment.failed, refund.processed and refund.failed drive the order state
 * machine (orders/order-lifecycle.js).
 * Group bookings: payment_link.paid (the link's notes carry the order id and member index;
 * the link id is checked against the member's) records the member's payment; payment.captured
 * for the same payment is recognised as already processed.
 * Tournaments of the old web app: `payment.captured` for an order without notes whose id has
 * a `pendingRegistrations` document (the web app still creates them; remove this once it is
 * switched off).
 * Retired checkouts (`notes.kind` booking, split, and trial / coaching_plan / tournament
 * orders made before those moved to the payments platform): the payment is refunded in full.
 *
 * Deliveries are de-duplicated by `x-razorpay-event-id`; the handlers are idempotent anyway.
 */
import { orderLifecycle } from '#src/modules/orders/order-lifecycle.js';
import { ordersRepository } from '#src/modules/orders/orders.repository.js';
import { tournamentRegistrationService } from '#src/modules/tournaments/tournament-registration.service.js';
import { pendingRegistrationsRepository } from '#src/modules/tournaments/tournaments.repository.js';

import { getGateway } from './gateways/index.js';
import { refundPayment } from './refunds.js';

const ORDER_PAYMENT_EVENTS = new Set(['payment.authorized', 'payment.captured', 'payment.failed']);
const REFUND_EVENTS = new Set(['refund.processed', 'refund.failed']);
const LINK_EVENTS = new Set([
  'payment_link.paid',
  'payment_link.cancelled',
  'payment_link.expired',
]);
/** Payments for checkouts that no longer exist here: refunded in full. */
const RETIRED_KINDS = new Set(['booking', 'split', 'trial', 'coaching_plan']);
const OTHER_KINDS = new Set([...RETIRED_KINDS, 'tournament']);

async function orderNotes(orderId, log) {
  try {
    return (await getGateway('razorpay').fetchOrder(orderId)).notes;
  } catch (err) {
    log.warn({ err, orderId }, 'Could not fetch the Razorpay order for a webhook');
    return {};
  }
}

/** The Orders API order a payment belongs to: notes first, then by Razorpay order id. */
async function findOrderFor(notes, razorpayOrderId) {
  if (OTHER_KINDS.has(notes?.kind)) return null;
  if (notes?.kind === 'order' && notes.orderId) return ordersRepository.findById(notes.orderId);
  return razorpayOrderId ? ordersRepository.findByRazorpayOrderId(razorpayOrderId) : null;
}

async function handleRefund(type, refund, log) {
  if (!refund?.id || !refund.payment_id) return { kind: 'ignored', status: 'no_refund' };
  const order =
    refund.notes?.kind === 'order' && refund.notes.orderId
      ? await ordersRepository.findById(refund.notes.orderId)
      : await ordersRepository.findByRazorpayPaymentId(refund.payment_id);
  if (!order) return { kind: 'ignored', status: 'not_an_order_refund' };
  const result = await orderLifecycle.refundEvent(order.id, type, refund, log);
  log.info({ orderId: order.id, refundId: refund.id, type, ...result }, 'Refund webhook processed');
  return { kind: 'order', status: result.status };
}

/** The share a payment is for: by Razorpay order id, else (payment links) by the notes. */
function shareIndexFor(order, payment) {
  const byOrder = order.raw.shares.findIndex((s) => s.razorpayOrderId === payment.order_id);
  if (byOrder !== -1) return byOrder;
  const index = Number(payment.notes?.shareIndex);
  const share = Number.isInteger(index) ? order.raw.shares[index] : null;
  return share?.paymentLinkId ? index : -1;
}

const paidAtOf = (payment) =>
  Number.isFinite(payment?.created_at) ? new Date(payment.created_at * 1000) : null;

async function handleOrderPayment(type, payment, order, log) {
  const shareIndex = shareIndexFor(order, payment);
  if (shareIndex === -1) return { kind: 'order', status: 'not_found' };
  const ref = {
    orderId: order.id,
    shareIndex,
    paymentId: payment.id,
    amountPaise: Number.isFinite(payment.amount) ? payment.amount : null,
    ...(order.raw.shares[shareIndex].paymentLinkId && {
      paidAt: paidAtOf(payment),
      razorpayOrderId: payment.order_id ?? null,
    }),
  };
  let result;
  if (type === 'payment.authorized') {
    // When the member paid decides whether it was in time, not when the webhook arrived.
    result = await orderLifecycle.paymentAuthorized({ ...ref, paidAt: paidAtOf(payment) }, log);
  } else if (type === 'payment.captured') {
    // The organizer's share is auto-captured: its deadline is judged by when they paid.
    result = await orderLifecycle.paymentCaptured({ paidAt: paidAtOf(payment), ...ref }, log);
  } else {
    const reason = [payment.error_description, payment.error_reason].filter(Boolean).join(' / ');
    result = await orderLifecycle.paymentFailed({ ...ref, reason }, log);
  }
  log.info(
    { orderId: order.id, paymentId: payment.id, type, status: result.status },
    'Order payment webhook processed',
  );
  return { kind: 'order', status: result.status };
}

/**
 * A payment for a retired flow (the old /api/payment checkout, kind "booking",
 * /api/split-payment, kind "split", and the coaching checkouts from before the payments
 * platform) that arrived after the flow was removed: it is refunded in full.
 */
async function refundRetired(kind, paymentId, log) {
  const refund = await refundPayment(paymentId, {
    reason: `${kind} payment received after the ${kind} checkout was retired`,
    log,
  });
  log.warn({ kind, paymentId, refunded: refund.refunded }, 'Payment for a retired checkout');
  return { kind, status: refund.refunded ? 'refunded' : 'refund_failed' };
}

/** A split group's payment link was paid (retired /api/split-payment): refunded. */
async function handleSplitLink(type, event, link, notes, log) {
  const payment = event.payload?.payment?.entity ?? {};
  if (type !== 'payment_link.paid' || !payment.id) {
    return { kind: 'split', status: link.status ?? type };
  }
  // Links capture automatically: only a captured payment can be refunded.
  if (payment.status && payment.status !== 'captured') {
    return { kind: 'split', status: `payment_${payment.status}` };
  }
  return refundRetired('split', payment.id, log);
}

/**
 * payment_link.paid: a group member paid their link. The order comes from the link's notes
 * (or its id); the member must own that link, and the amount must be their share.
 */
async function handlePaymentLink(type, event, log) {
  const link = event.payload?.payment_link?.entity ?? {};
  if (!link.id) return { kind: 'ignored', status: 'no_payment_link' };
  const notes = link.notes ?? {};
  if (notes.kind === 'split') return handleSplitLink(type, event, link, notes, log);
  const order =
    (notes.kind === 'order' && notes.orderId
      ? await ordersRepository.findById(notes.orderId)
      : null) ?? (await ordersRepository.findByPaymentLinkId(link.id));
  if (!order) return { kind: 'ignored', status: 'not_a_group_booking' };
  const shareIndex = order.raw.shares.findIndex((s) => s.paymentLinkId === link.id);
  if (shareIndex === -1) return { kind: 'order', status: 'not_found' };
  if (type !== 'payment_link.paid') {
    log.info(
      { orderId: order.id, memberIndex: shareIndex, linkStatus: link.status, type },
      'Payment link event',
    );
    return { kind: 'order', status: link.status ?? type };
  }
  const payment = event.payload?.payment?.entity ?? {};
  if (!payment.id) return { kind: 'order', status: 'no_payment' };
  if (payment.status && payment.status !== 'captured') {
    // Links capture automatically: payment.captured / the sweeper picks it up once captured.
    return { kind: 'order', status: `payment_${payment.status}` };
  }
  const result = await orderLifecycle.paymentCaptured(
    {
      orderId: order.id,
      shareIndex,
      paymentId: payment.id,
      amountPaise: Number.isFinite(payment.amount) ? payment.amount : null,
      paidAt: paidAtOf(payment),
      razorpayOrderId: payment.order_id ?? link.order_id ?? null,
    },
    log,
  );
  log.info(
    {
      orderId: order.id,
      groupBookingId: order.splitGroupId,
      memberIndex: shareIndex,
      paymentId: payment.id,
      status: result.status,
    },
    'Payment link webhook processed',
  );
  return { kind: 'order', status: result.status };
}

async function route(event, log) {
  const type = event?.event;
  if (REFUND_EVENTS.has(type)) return handleRefund(type, event.payload?.refund?.entity, log);
  if (LINK_EVENTS.has(type)) return handlePaymentLink(type, event, log);
  if (!ORDER_PAYMENT_EVENTS.has(type)) return { kind: 'ignored', status: type ?? 'unknown' };

  const payment = event.payload?.payment?.entity ?? {};
  const orderId = payment.order_id;
  const paymentId = payment.id;
  if (!orderId || !paymentId) return { kind: 'ignored', status: 'no_order' };

  const order = await findOrderFor(payment.notes, orderId);
  if (order) return handleOrderPayment(type, payment, order, log);
  if (type !== 'payment.captured') return { kind: 'ignored', status: type };

  let notes = payment.notes?.kind ? payment.notes : await orderNotes(orderId, log);
  if (notes.kind === 'order') {
    const byNotes = await findOrderFor(notes, orderId);
    // The notes may only be on the Razorpay order (payment links): they name the member.
    if (byNotes) return handleOrderPayment(type, { ...payment, notes }, byNotes, log);
  }
  if (!notes.kind) {
    const registration = await pendingRegistrationsRepository.findById(orderId);
    if (registration) notes = { kind: 'tournament', tournamentId: registration.tournamentId };
  }

  if (RETIRED_KINDS.has(notes.kind)) return refundRetired(notes.kind, paymentId, log);
  if (notes.kind !== 'tournament') {
    log.info({ orderId, paymentId }, 'Webhook payment matches no order or registration');
    return { kind: 'unknown', status: 'not_found' };
  }
  const result = await tournamentRegistrationService.confirmRegistration(orderId, paymentId, {
    tournamentId: notes.tournamentId,
    log,
  });
  log.info(
    { orderId, paymentId, kind: notes.kind, status: result.status },
    'Payment webhook processed',
  );
  return { kind: notes.kind, status: result.status };
}

export const paymentWebhookService = {
  /**
   * Called by webhook.service.js, which already checked the signature and claimed the event
   * id in `paymentEvents`, for events about payments that have no `payments` document.
   * @param {object} event parsed webhook body
   * @param {import('pino').Logger} log
   * @returns {Promise<{ kind: string, status: string }>}
   */
  handle(event, log) {
    return route(event, log);
  },
};
