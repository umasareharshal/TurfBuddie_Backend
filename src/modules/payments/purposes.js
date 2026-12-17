/**
 * Purpose handlers: what each feature does when its payment is captured, expires or is refunded.
 * The payments platform knows nothing about bookings, split groups or trials; each feature
 * registers a handler once (at import time) for its PAYMENT_PURPOSE value:
 *
 *   registerPurpose(PAYMENT_PURPOSE.TURF_BOOKING, {
 *     async fulfil(payment, { tx, gatewayPayment, now }) {
 *       // Inside the capture transaction: do ALL reads first, then writes (Firestore rule).
 *       // Grant the thing (confirm the booking...) and return { ok: true, result }, or
 *       // return { reject: 'slot no longer available' } to have the payment refunded in full.
 *     },
 *     async onFulfilled(payment, result, log) {},  // after commit: notifications
 *     async onRejected(payment, reason, log) {},   // after commit: tell the customer
 *     async onExpired(payment, log) {},            // never paid: release holds
 *     async onFailed(payment, attempt, log) {},    // one attempt failed (customer may retry)
 *     async onRefundUpdated(payment, refund, log) {}, // refund processed / failed
 *     async getResult(payment) {},                 // result for a repeated verify / status call
 *   });
 *
 * Only `fulfil` is required. Hooks after commit must not throw (errors are logged).
 */

/**
 * @typedef {object} PurposeHandler
 * @property {(payment: object, ctx: { tx: import('firebase-admin/firestore').Transaction,
 *   gatewayPayment: import('./gateways/payment-gateway.js').GatewayPayment, now: Date })
 *   => Promise<{ ok: true, result?: unknown } | { reject: string }>} fulfil
 * @property {(payment: object, result: unknown, log: import('pino').Logger) => Promise<void>} [onFulfilled]
 * @property {(payment: object, reason: string, log: import('pino').Logger) => Promise<void>} [onRejected]
 * @property {(payment: object, log: import('pino').Logger) => Promise<void>} [onExpired]
 * @property {(payment: object, attempt: object, log: import('pino').Logger) => Promise<void>} [onFailed]
 * @property {(payment: object, refund: object, log: import('pino').Logger) => Promise<void>} [onRefundUpdated]
 * @property {(payment: object) => Promise<unknown>} [getResult]
 */

const HOOKS = [
  'onFulfilled',
  'onRejected',
  'onExpired',
  'onFailed',
  'onRefundUpdated',
  'getResult',
];

/** @type {Map<string, PurposeHandler>} */
const handlers = new Map();

/** @param {string} purpose @param {PurposeHandler} handler */
export function registerPurpose(purpose, handler) {
  if (typeof handler?.fulfil !== 'function') {
    throw new TypeError(`Payment purpose "${purpose}" needs a fulfil(payment, ctx) function`);
  }
  for (const hook of HOOKS) {
    if (handler[hook] !== undefined && typeof handler[hook] !== 'function') {
      throw new TypeError(`Payment purpose "${purpose}": ${hook} must be a function`);
    }
  }
  handlers.set(purpose, handler);
}

export function hasPurpose(purpose) {
  return handlers.has(purpose);
}

/** @returns {PurposeHandler} */
export function getPurpose(purpose) {
  const handler = handlers.get(purpose);
  if (!handler) throw new Error(`No handler registered for payment purpose "${purpose}"`);
  return handler;
}

/** Tests: forget a handler. */
export function unregisterPurpose(purpose) {
  handlers.delete(purpose);
}

/**
 * Runs an after-commit hook; never throws (the money state is already saved).
 * @returns {Promise<unknown>}
 */
export async function runHook(purpose, hook, args, log) {
  const fn = handlers.get(purpose)?.[hook];
  if (!fn) return undefined;
  try {
    return await fn(...args);
  } catch (err) {
    log?.error({ err, purpose, hook }, 'Payment purpose hook failed');
    return undefined;
  }
}
