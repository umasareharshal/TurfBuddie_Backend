/**
 * Gateway registry. Code asks for a gateway by name (stored on each payment) or gets the
 * configured default (PAYMENT_PROVIDER), never imports a gateway class directly.
 *
 *   getGateway()            // the default, for new payments
 *   getGateway(p.gateway)   // the one a stored payment was made with
 *
 * Tests swap in a fake with registerGateway('razorpay', fake) and undo it with resetGateways().
 */
import { config } from '#src/config/index.js';

import { RazorpayGateway } from './razorpay.gateway.js';

/** @type {Record<string, () => import('./payment-gateway.js').PaymentGateway>} */
const factories = {
  razorpay: () => new RazorpayGateway(),
};

const instances = new Map();

/** @returns {import('./payment-gateway.js').PaymentGateway} */
export function getGateway(name = config.payments.provider) {
  if (!instances.has(name)) {
    const factory = factories[name];
    if (!factory) throw new Error(`Unknown payment gateway "${name}"`);
    instances.set(name, factory());
  }
  return instances.get(name);
}

/** Tests: use `gateway` for `name` until resetGateways(). */
export function registerGateway(name, gateway) {
  instances.set(name, gateway);
}

export function resetGateways() {
  instances.clear();
}
