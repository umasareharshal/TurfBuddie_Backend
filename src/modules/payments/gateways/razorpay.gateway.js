/**
 * Razorpay implementation of PaymentGateway: orders, Checkout signature, payments, refunds and
 * webhooks. Orders are created with automatic capture, so a successful payment is captured at
 * once (an authorized-but-never-captured payment would be refunded by Razorpay days later).
 *
 * Built on the raw Razorpay API (./razorpay.api.js): this class only translates
 * between Razorpay's shapes and the gateway interface's.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

import { config } from '#src/config/index.js';
import { AppError } from '#src/core/errors/index.js';

import { GatewayError, InvalidWebhookError, PaymentGateway } from './payment-gateway.js';
import { createRazorpayApi, razorpayApi } from './razorpay.api.js';

const describe = (err) => err?.error?.description ?? err?.message ?? String(err);

/** Razorpay notes: at most 15 keys, values up to 256 characters. */
const toNotes = (notes = {}) =>
  Object.fromEntries(
    Object.entries(notes)
      .filter(([, v]) => v !== undefined && v !== null)
      .slice(0, 15)
      .map(([k, v]) => [k, String(v).slice(0, 256)]),
  );

const WEBHOOK_TYPES = new Set([
  'payment.authorized',
  'payment.captured',
  'payment.failed',
  'refund.processed',
  'refund.failed',
]);

/** Razorpay payment entity -> GatewayPayment. */
export function normalizeRazorpayPayment(entity = {}) {
  return {
    id: entity.id,
    orderId: entity.order_id ?? null,
    status: entity.status,
    amountPaise: Number.isFinite(entity.amount) ? entity.amount : null, // null: not reported
    amountRefundedPaise: Number(entity.amount_refunded ?? 0),
    currency: entity.currency ?? 'INR',
    method: entity.method ?? null,
    createdAt: entity.created_at ? new Date(entity.created_at * 1000) : null,
    errorReason:
      [entity.error_description, entity.error_reason].filter(Boolean).join(' / ') || null,
    notes:
      entity.notes && typeof entity.notes === 'object' && !Array.isArray(entity.notes)
        ? entity.notes
        : {},
  };
}

/** Razorpay refund entity -> GatewayRefund. */
export function normalizeRazorpayRefund(entity = {}) {
  return {
    id: entity.id,
    paymentId: entity.payment_id,
    amountPaise: Number(entity.amount ?? 0),
    status: entity.status === 'processed' || entity.status === 'failed' ? entity.status : 'pending',
    notes:
      entity.notes && typeof entity.notes === 'object' && !Array.isArray(entity.notes)
        ? entity.notes
        : {},
  };
}

/** Errors from the raw API: the SDK error, or an Error wrapping it as `cause`. */
const statusOf = (err) => err?.statusCode ?? err?.cause?.statusCode ?? null;

/** Razorpay payment link entity -> GatewayPaymentLink. */
export function normalizeRazorpayLink(entity = {}) {
  return {
    id: entity.id,
    url: entity.short_url ?? null,
    status: entity.status ?? 'created',
    orderId: entity.order_id ?? null,
    payments: (Array.isArray(entity.payments) ? entity.payments : []).map((p) => ({
      paymentId: p.payment_id,
      amountPaise: Number.isFinite(p.amount) ? p.amount : null,
      status: p.status,
      createdAt: Number.isFinite(p.created_at) ? new Date(p.created_at * 1000) : null,
    })),
  };
}

export class RazorpayGateway extends PaymentGateway {
  /**
   * @param {{ keyId?: string, keySecret?: string, webhookSecret?: string, api?: object,
   *           client?: object }} [options]
   *   api: the raw Razorpay API (./razorpay.api.js; the default)
   *   client: a Razorpay SDK client to build the raw API on (tests pass a fake)
   *   Secrets default to the configured ones.
   */
  constructor({ keyId, keySecret, webhookSecret, api, client } = {}) {
    super();
    const { razorpay } = config.payments;
    this.keyId = keyId ?? razorpay.keyId ?? null;
    this.keySecret = keySecret ?? razorpay.keySecret ?? null;
    this.webhookSecret = webhookSecret ?? razorpay.webhookSecret ?? null;
    this.api = api ?? (client ? createRazorpayApi(() => client) : razorpayApi);
  }

  get name() {
    return 'razorpay';
  }

  supports(capability) {
    return capability === 'manualCapture' || capability === 'paymentLinks';
  }

  /** Runs a raw API call; errors become GatewayError (retryable for network / 5xx / 429). */
  async call(what, fn) {
    try {
      return await fn(this.api);
    } catch (err) {
      if (err instanceof AppError || err instanceof GatewayError) throw err;
      const statusCode = statusOf(err);
      throw new GatewayError(`Razorpay ${what} failed: ${describe(err.cause ?? err)}`, {
        cause: err,
        statusCode,
        retryable: !statusCode || statusCode >= 500 || statusCode === 429,
      });
    }
  }

  async createOrder({ amountPaise, reference, notes, capture = 'automatic' }) {
    const order = await this.call('order', (api) =>
      api.createOrder({ amountPaise, receipt: String(reference), notes: toNotes(notes), capture }),
    );
    return { gatewayOrderId: order.id, amountPaise: order.amount, currency: order.currency };
  }

  async fetchOrder(gatewayOrderId) {
    const order = await this.call('order fetch', (api) => api.fetchOrder(gatewayOrderId));
    return {
      id: order?.id ?? gatewayOrderId,
      amountPaise: Number(order?.amount ?? 0),
      status: order?.status ?? 'created',
      notes: order?.notes && typeof order.notes === 'object' ? order.notes : {},
    };
  }

  checkoutParams({ gatewayOrderId, amountPaise, currency }) {
    return {
      keyId: this.api.keyId?.() ?? this.keyId,
      orderId: gatewayOrderId,
      amount: amountPaise,
      currency,
    };
  }

  /** HMAC-SHA256(key secret, "<orderId>|<paymentId>"). */
  verifyClientSignature({ gatewayOrderId, gatewayPaymentId, signature }) {
    return this.hmacMatches(`${gatewayOrderId}|${gatewayPaymentId}`, signature, this.keySecret);
  }

  async fetchPayment(gatewayPaymentId) {
    const entity = await this.call('payment fetch', (api) => api.fetchPayment(gatewayPaymentId));
    return normalizeRazorpayPayment(entity);
  }

  async listOrderPayments(gatewayOrderId) {
    const items = await this.call('order payments', (api) =>
      api.fetchOrderPayments(gatewayOrderId),
    );
    return (items ?? []).map(normalizeRazorpayPayment);
  }

  async capturePayment(gatewayPaymentId, amountPaise) {
    return this.call('capture', (api) => api.capturePayment(gatewayPaymentId, amountPaise));
  }

  async refund(gatewayPaymentId, { amountPaise, reason, refundKey, notes = {}, instant = false }) {
    const entity = await this.call(`refund for ${gatewayPaymentId}`, (api) =>
      api.createRefund(gatewayPaymentId, {
        amount: amountPaise,
        speed: instant ? 'optimum' : 'normal',
        notes: toNotes({ ...notes, refund_key: refundKey, reason }),
      }),
    );
    return normalizeRazorpayRefund(entity);
  }

  async listRefunds(gatewayPaymentId) {
    const items = await this.call('refund list', (api) =>
      api.fetchPaymentRefunds(gatewayPaymentId),
    );
    return (items ?? []).map(normalizeRazorpayRefund);
  }

  refundKeyOf(gatewayRefund) {
    return gatewayRefund?.notes?.refund_key ?? null;
  }

  async createPaymentLink({
    amountPaise,
    reference,
    description,
    customer,
    notes,
    expiresAt = null,
    callbackUrl = null,
    notify = false,
  }) {
    const link = await this.call('payment link', (api) =>
      api.createPaymentLink({
        amountPaise,
        referenceId: String(reference),
        description,
        customer,
        notes: toNotes(notes),
        expireBy: expiresAt,
        callbackUrl,
        notify,
      }),
    );
    return normalizeRazorpayLink(link);
  }

  async fetchPaymentLink(linkId) {
    return normalizeRazorpayLink(
      await this.call('payment link fetch', (api) => api.fetchPaymentLink(linkId)),
    );
  }

  async cancelPaymentLink(linkId) {
    return this.call('payment link cancel', (api) => api.cancelPaymentLink(linkId));
  }

  /** Webhook signature: HMAC-SHA256(webhook secret, raw body), header x-razorpay-signature. */
  parseWebhook(rawBody, header) {
    if (
      !rawBody ||
      !this.hmacMatches(rawBody, header('x-razorpay-signature'), this.webhookSecret)
    ) {
      throw new InvalidWebhookError();
    }
    let body;
    try {
      body = JSON.parse(rawBody.toString('utf8'));
    } catch {
      throw new InvalidWebhookError('Webhook body is not JSON');
    }
    const gatewayType = String(body?.event ?? '');
    const paymentEntity = body?.payload?.payment?.entity;
    const refundEntity = body?.payload?.refund?.entity;
    return {
      eventId: header('x-razorpay-event-id') ?? null,
      type: WEBHOOK_TYPES.has(gatewayType) ? gatewayType : 'other',
      gatewayType,
      ...(paymentEntity && { payment: normalizeRazorpayPayment(paymentEntity) }),
      ...(refundEntity && { refund: normalizeRazorpayRefund(refundEntity) }),
      raw: body,
    };
  }

  hmacMatches(payload, signature, secret) {
    if (!secret) throw new AppError('Payments are not configured', 500, 'CONFIG_ERROR');
    if (typeof signature !== 'string' || !/^[0-9a-f]{64}$/i.test(signature)) return false;
    const expected = createHmac('sha256', secret).update(payload).digest();
    return timingSafeEqual(expected, Buffer.from(signature, 'hex'));
  }
}
