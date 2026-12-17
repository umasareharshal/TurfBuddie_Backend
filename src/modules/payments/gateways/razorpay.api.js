/**
 * The raw Razorpay API (Razorpay's own field names): orders, payments, refunds and payment
 * links. Only RazorpayGateway (./razorpay.gateway.js) uses it; features use the gateway
 * interface instead. All amounts are in paise (₹1 = 100 paise).
 */
import Razorpay from 'razorpay';

import { config } from '#src/config/index.js';
import { AppError } from '#src/core/errors/index.js';

let client;

/** The SDK client built from the configured keys (created on first use). */
function defaultClient() {
  const { keyId, keySecret } = config.payments.razorpay;
  if (!keyId || !keySecret) throw new AppError('Payments are not configured', 500, 'CONFIG_ERROR');
  client ??= new Razorpay({ key_id: keyId, key_secret: keySecret });
  return client;
}

/** Errors from the SDK carry { statusCode, error: { code, description } }. */
const describe = (err) => err?.error?.description ?? err?.message ?? String(err);

/**
 * The raw Razorpay API on an SDK client (tests pass a fake one).
 * @param {() => object} razorpay returns the Razorpay SDK client (tests pass a fake)
 */
export function createRazorpayApi(razorpay) {
  return {
    /** Public key id the apps need to open Razorpay Checkout. */
    keyId: () => config.payments.razorpay.keyId ?? null,

    /**
     * @param {{ amountPaise: number, receipt: string, notes: Record<string, string>,
     *           capture?: 'automatic' | 'manual' }} order
     *   capture: omitted = the account's Dashboard setting (old checkouts);
     *   'automatic' = `payment_capture: 1` (Razorpay captures as soon as the payment succeeds);
     *   'manual' = the payment stays "authorized" until capturePayment(); Razorpay voids it
     *   (refund to the payer, no fee) after `manualCaptureExpiryMinutes`.
     * @returns {Promise<{ id: string, amount: number, currency: string }>}
     */
    async createOrder({ amountPaise, receipt, notes, capture }) {
      return razorpay().orders.create({
        amount: amountPaise,
        currency: config.payments.currency,
        receipt: receipt.slice(0, 40),
        notes,
        ...(capture === 'automatic' && { payment_capture: 1 }),
        ...(capture === 'manual' && {
          payment: {
            capture: 'manual',
            capture_options: {
              manual_expiry_period: config.payments.manualCaptureExpiryMinutes,
              refund_speed: 'normal',
            },
          },
        }),
      });
    },

    fetchOrder: (orderId) => razorpay().orders.fetch(orderId),

    fetchPayment: (paymentId) => razorpay().payments.fetch(paymentId),

    /**
     * Every payment attempt made on a Razorpay order (GET /v1/orders/{id}/payments). Used to
     * find out on the server whether an order was paid when neither the app's verify call nor
     * the webhook arrived. @returns {Promise<Array<{ id: string, status: string, amount: number }>>}
     */
    async fetchOrderPayments(orderId) {
      const res = await razorpay().orders.fetchPayments(orderId);
      return Array.isArray(res?.items) ? res.items : [];
    },

    /**
     * Captures an authorized payment (POST /v1/payments/{id}/capture). Capturing an already
     * captured payment is treated as done.
     * @returns {Promise<{ status: string, alreadyCaptured: boolean }>}
     */
    async capturePayment(paymentId, amountPaise) {
      try {
        const payment = await razorpay().payments.capture(
          paymentId,
          amountPaise,
          config.payments.currency,
        );
        return { status: payment?.status ?? 'captured', alreadyCaptured: false };
      } catch (err) {
        if (/already been captured/i.test(describe(err))) {
          return { status: 'captured', alreadyCaptured: true };
        }
        throw new Error(`Razorpay capture failed for ${paymentId}: ${describe(err)}`, {
          cause: err,
        });
      }
    },

    /**
     * Creates a refund and returns Razorpay's refund entity unchanged (no "already refunded"
     * handling): used by the payments platform's refund engine, which stores its own refund key
     * in the notes and checks existing refunds itself.
     */
    createRefund: (paymentId, params) => razorpay().payments.refund(paymentId, params),

    /**
     * Every refund made on a payment (GET /v1/payments/{id}/refunds), newest first. Used before
     * refunding (never refund twice) and to learn a refund's final status when its webhook is
     * lost. @returns {Promise<Array<{ id: string, amount: number, status: string }>>}
     */
    async fetchPaymentRefunds(paymentId) {
      const res = await razorpay().payments.fetchMultipleRefund(paymentId, { count: 100 });
      return Array.isArray(res?.items) ? res.items : [];
    },

    /**
     * Payment Link (POST /v1/payment_links) for one person's share. Payments made on a link are
     * captured automatically. `accept_partial` is off, so only the exact amount can be paid.
     * @param {{ amountPaise: number, referenceId: string, description: string,
     *   customer: { name: string, contact?: string, email?: string },
     *   notes: Record<string, string>, expireBy?: Date | null, callbackUrl?: string | null,
     *   notify?: boolean }} link
     *   notify: let Razorpay also send its own SMS / email with the link.
     * @returns {Promise<{ id: string, short_url: string, status: string, reference_id: string }>}
     */
    async createPaymentLink({
      amountPaise,
      referenceId,
      description,
      customer,
      notes,
      expireBy = null,
      callbackUrl = null,
      notify = false,
    }) {
      return razorpay().paymentLink.create({
        amount: amountPaise,
        currency: config.payments.currency,
        accept_partial: false,
        reference_id: referenceId.slice(0, 40),
        description: description.slice(0, 2048),
        customer: Object.fromEntries(Object.entries(customer).filter(([, v]) => Boolean(v))),
        notify: { sms: notify, email: notify },
        reminder_enable: false,
        notes,
        ...(expireBy && { expire_by: Math.floor(expireBy.getTime() / 1000) }),
        ...(callbackUrl && { callback_url: callbackUrl, callback_method: 'get' }),
      });
    },

    /** @returns {Promise<{ id: string, status: string, order_id?: string, payments?: Array<{ payment_id: string, amount: number, status: string, created_at: number }> | null }>} */
    fetchPaymentLink: (linkId) => razorpay().paymentLink.fetch(linkId),

    /**
     * Cancels a Payment Link so it no longer accepts payments. A link that is already paid,
     * cancelled or expired cannot be cancelled: its current status is returned instead.
     * @returns {Promise<{ status: string }>}
     */
    async cancelPaymentLink(linkId) {
      try {
        const link = await razorpay().paymentLink.cancel(linkId);
        return { status: link?.status ?? 'cancelled' };
      } catch (err) {
        let link;
        try {
          link = await razorpay().paymentLink.fetch(linkId);
        } catch {
          throw new Error(`Razorpay could not cancel payment link ${linkId}: ${describe(err)}`, {
            cause: err,
          });
        }
        if (['paid', 'cancelled', 'expired'].includes(link?.status)) return { status: link.status };
        throw new Error(`Razorpay could not cancel payment link ${linkId}: ${describe(err)}`, {
          cause: err,
        });
      }
    },
  };
}

/** The Razorpay API with the configured keys. */
export const razorpayApi = createRazorpayApi(defaultClient);
