/**
 * The contract every payment gateway implements (Razorpay today; others later).
 *
 * The rest of the app only talks to this interface, through `getGateway()` in ./index.js, and
 * only sees the normalized shapes below: no gateway-specific field names leak out. All amounts
 * are integer paise.
 *
 * To add a gateway: extend PaymentGateway, implement every method, register its factory in
 * ./index.js and add its name to PAYMENT_PROVIDER in src/config/env.js.
 *
 * Optional capabilities (check with supports(name) before use):
 *   'manualCapture'  createOrder({ capture: 'manual' }) + capturePayment(): the payment is only
 *                    authorized until captured, and released by the gateway if never captured
 *   'paymentLinks'   createPaymentLink / fetchPaymentLink / cancelPaymentLink
 */

/**
 * @typedef {'created' | 'authorized' | 'captured' | 'refunded' | 'failed'} GatewayPaymentStatus
 *
 * @typedef {object} GatewayOrder
 * @property {string} gatewayOrderId
 * @property {number} amountPaise
 * @property {string} currency
 *
 * @typedef {object} GatewayPayment
 * @property {string} id                 the gateway's payment id
 * @property {string | null} orderId     the gateway's order id
 * @property {GatewayPaymentStatus} status
 * @property {number | null} amountPaise   null when the gateway did not report it
 * @property {number} amountRefundedPaise
 * @property {string} currency
 * @property {string | null} method      upi, card, netbanking, wallet...
 * @property {Date | null} createdAt
 * @property {string | null} errorReason why the payment failed (failed payments only)
 * @property {Record<string, string>} notes
 *
 * @typedef {object} GatewayOrderInfo
 * @property {string} id
 * @property {number} amountPaise
 * @property {string} status
 * @property {Record<string, string>} notes
 *
 * @typedef {object} GatewayPaymentLink
 * @property {string} id
 * @property {string | null} url          the link the payer opens
 * @property {string} status              created, paid, cancelled, expired...
 * @property {string | null} orderId      the gateway order behind the link, once paid
 * @property {Array<{ paymentId: string, amountPaise: number, status: string,
 *   createdAt: Date | null }>} payments
 *
 * @typedef {'pending' | 'processed' | 'failed'} GatewayRefundStatus
 *
 * @typedef {object} GatewayRefund
 * @property {string} id
 * @property {string} paymentId
 * @property {number} amountPaise
 * @property {GatewayRefundStatus} status
 * @property {Record<string, string>} notes
 *
 * @typedef {'payment.authorized' | 'payment.captured' | 'payment.failed' | 'refund.processed'
 *   | 'refund.failed' | 'other'} WebhookEventType
 *
 * @typedef {object} WebhookEvent
 * @property {string | null} eventId      unique per event; used to ignore redeliveries
 * @property {WebhookEventType} type
 * @property {string} gatewayType         the gateway's own event name
 * @property {GatewayPayment} [payment]
 * @property {GatewayRefund} [refund]
 * @property {object} raw                 the parsed body, for code that still needs it
 */

/** A gateway call failed. `retryable` = a network / 5xx error that may succeed later. */
export class GatewayError extends Error {
  constructor(message, { cause, statusCode, retryable = false } = {}) {
    super(message, { cause });
    this.name = 'GatewayError';
    this.statusCode = statusCode ?? null;
    this.retryable = retryable;
  }
}

/** Webhook body or signature rejected. */
export class InvalidWebhookError extends Error {
  constructor(message = 'Invalid webhook signature') {
    super(message);
    this.name = 'InvalidWebhookError';
  }
}

const notImplemented = (name) => {
  throw new Error(`PaymentGateway.${name} is not implemented`);
};

/** @abstract */
export class PaymentGateway {
  /** @returns {string} e.g. "razorpay" */
  get name() {
    return notImplemented('name');
  }

  /** @param {'manualCapture' | 'paymentLinks'} capability */
  // eslint-disable-next-line no-unused-vars
  supports(capability) {
    return false;
  }

  /**
   * Creates an order the customer pays in the gateway's checkout.
   * @param {{ amountPaise: number, currency: string, reference: string,
   *           notes: Record<string, string>, capture?: 'automatic' | 'manual' }} input
   *   reference: our id (shown in the gateway dashboard)
   *   capture: 'automatic' (default) or 'manual' (needs supports('manualCapture'))
   * @returns {Promise<GatewayOrder>}
   */
  // eslint-disable-next-line no-unused-vars
  async createOrder(input) {
    return notImplemented('createOrder');
  }

  /**
   * What the app needs to open the gateway's checkout for an order.
   * @param {{ gatewayOrderId: string, amountPaise: number, currency: string }} order
   * @returns {Record<string, unknown>}
   */
  // eslint-disable-next-line no-unused-vars
  checkoutParams(order) {
    return notImplemented('checkoutParams');
  }

  /**
   * Checks the proof of payment the app sends back after checkout.
   * @param {{ gatewayOrderId: string, gatewayPaymentId: string, signature: string }} input
   * @returns {boolean}
   */
  // eslint-disable-next-line no-unused-vars
  verifyClientSignature(input) {
    return notImplemented('verifyClientSignature');
  }

  /** @param {string} gatewayOrderId @returns {Promise<GatewayOrderInfo>} */
  // eslint-disable-next-line no-unused-vars
  async fetchOrder(gatewayOrderId) {
    return notImplemented('fetchOrder');
  }

  /** @param {string} gatewayPaymentId @returns {Promise<GatewayPayment>} */
  // eslint-disable-next-line no-unused-vars
  async fetchPayment(gatewayPaymentId) {
    return notImplemented('fetchPayment');
  }

  /** Every payment attempt made on an order. @returns {Promise<GatewayPayment[]>} */
  // eslint-disable-next-line no-unused-vars
  async listOrderPayments(gatewayOrderId) {
    return notImplemented('listOrderPayments');
  }

  /**
   * Captures an authorized payment (manual capture). Capturing twice is not an error.
   * @returns {Promise<{ status: string, alreadyCaptured: boolean }>}
   */
  // eslint-disable-next-line no-unused-vars
  async capturePayment(gatewayPaymentId, amountPaise) {
    return notImplemented('capturePayment');
  }

  /**
   * Refunds (part of) a captured payment.
   * @param {string} gatewayPaymentId
   * @param {{ amountPaise: number, reason: string, refundKey: string,
   *           notes?: Record<string, string>, instant?: boolean }} input
   *   refundKey: our refund id; stored on the gateway's refund so a retry can find it
   * @returns {Promise<GatewayRefund>}
   */
  // eslint-disable-next-line no-unused-vars
  async refund(gatewayPaymentId, input) {
    return notImplemented('refund');
  }

  /** Refunds already made on a payment. @returns {Promise<GatewayRefund[]>} */
  // eslint-disable-next-line no-unused-vars
  async listRefunds(gatewayPaymentId) {
    return notImplemented('listRefunds');
  }

  /** The refund key given to refund(), read back from a gateway refund. */
  // eslint-disable-next-line no-unused-vars
  refundKeyOf(gatewayRefund) {
    return notImplemented('refundKeyOf');
  }

  /**
   * A payment link for one payer (needs supports('paymentLinks')).
   * @param {{ amountPaise: number, reference: string, description: string,
   *   customer: { name: string, contact?: string, email?: string },
   *   notes: Record<string, string>, expiresAt?: Date | null, callbackUrl?: string | null,
   *   notify?: boolean }} input
   *   notify: let the gateway also send its own SMS / email with the link
   * @returns {Promise<GatewayPaymentLink>}
   */
  // eslint-disable-next-line no-unused-vars
  async createPaymentLink(input) {
    return notImplemented('createPaymentLink');
  }

  /** @returns {Promise<GatewayPaymentLink>} */
  // eslint-disable-next-line no-unused-vars
  async fetchPaymentLink(linkId) {
    return notImplemented('fetchPaymentLink');
  }

  /**
   * Stops a link from taking payments. A link that is already paid, cancelled or expired
   * returns its current status instead of failing. @returns {Promise<{ status: string }>}
   */
  // eslint-disable-next-line no-unused-vars
  async cancelPaymentLink(linkId) {
    return notImplemented('cancelPaymentLink');
  }

  /**
   * Verifies and parses a webhook. Throws InvalidWebhookError when the signature is wrong.
   * @param {Buffer} rawBody
   * @param {(name: string) => string | undefined} header  reads a request header
   * @returns {WebhookEvent}
   */
  // eslint-disable-next-line no-unused-vars
  parseWebhook(rawBody, header) {
    return notImplemented('parseWebhook');
  }
}
