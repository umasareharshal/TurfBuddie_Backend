/**
 * In-memory stand-in for the Razorpay SDK client (`new Razorpay(...)`), for tests of the
 * payments platform. Pass it to `new RazorpayGateway({ ..., client })` so the real gateway code
 * (normalization, signatures, webhook parsing) runs against it.
 *
 *   const rzp = createFakeRazorpayClient();
 *   const payment = rzp.pay(orderId);                 // customer pays: a captured payment
 *   rzp.failRefunds(2);                               // the next 2 refunds of its payments throw (502)
 */
export function createFakeRazorpayClient() {
  let counter = 0;
  const next = (prefix) => `${prefix}_FAKE${String((counter += 1)).padStart(8, '0')}`;
  const orders = new Map();
  const payments = new Map();
  const refunds = new Map();
  let refundFailures = 0;
  const calls = { refund: 0, createOrder: 0 };

  const now = () => Math.floor(Date.now() / 1000);
  const notFound = () =>
    Object.assign(new Error('not found'), {
      statusCode: 400,
      error: { description: 'The id provided does not exist' },
    });

  const client = {
    orders: {
      async create({ amount, currency, receipt, notes }) {
        calls.createOrder += 1;
        const order = { id: next('order'), amount, currency, receipt, notes, status: 'created' };
        orders.set(order.id, order);
        return order;
      },
      async fetch(id) {
        if (!orders.has(id)) throw notFound();
        return orders.get(id);
      },
      async fetchPayments(orderId) {
        const items = [...payments.values()].filter((p) => p.order_id === orderId);
        return { count: items.length, items };
      },
    },
    payments: {
      async fetch(id) {
        if (!payments.has(id)) throw notFound();
        return payments.get(id);
      },
      async refund(paymentId, { amount, notes }) {
        calls.refund += 1;
        const payment = payments.get(paymentId);
        // Unknown payments first: a refund job also picks up open refunds other runs left in the
        // shared DEV database, and those must not use up the failures a test asked for.
        if (!payment) throw notFound();
        if (refundFailures > 0) {
          refundFailures -= 1;
          throw Object.assign(new Error('gateway down'), {
            statusCode: 502,
            error: { description: 'Gateway temporarily unavailable' },
          });
        }
        const left = payment.amount - payment.amount_refunded;
        if (amount > left) {
          throw Object.assign(new Error('too much'), {
            statusCode: 400,
            error: { description: 'The refund amount exceeds the amount left' },
          });
        }
        payment.amount_refunded += amount;
        if (payment.amount_refunded === payment.amount) payment.status = 'refunded';
        const refund = {
          id: next('rfnd'),
          payment_id: paymentId,
          amount,
          notes,
          status: client.refundStatus,
          created_at: now(),
        };
        refunds.set(refund.id, refund);
        return refund;
      },
      async fetchMultipleRefund(paymentId) {
        const items = [...refunds.values()].filter((r) => r.payment_id === paymentId);
        return { count: items.length, items };
      },
    },

    /** Status new refunds get ('processed' by default; 'pending' to test webhooks). */
    refundStatus: 'processed',
    orders_: orders,
    payments_: payments,
    refunds_: refunds,
    calls,

    /** The customer pays an order. @returns {object} the Razorpay payment entity */
    pay(orderId, { amount, status = 'captured', errorReason } = {}) {
      const order = orders.get(orderId);
      if (!order) throw new Error(`No fake order ${orderId}`);
      const payment = {
        id: next('pay'),
        entity: 'payment',
        order_id: orderId,
        amount: amount ?? order.amount,
        amount_refunded: 0,
        currency: order.currency,
        status,
        method: 'upi',
        created_at: now(),
        notes: order.notes,
        ...(errorReason && { error_description: errorReason, error_reason: 'payment_failed' }),
      };
      payments.set(payment.id, payment);
      if (status === 'captured') order.status = 'paid';
      return payment;
    },

    failRefunds(count) {
      refundFailures = count;
    },

    reset() {
      orders.clear();
      payments.clear();
      refunds.clear();
      refundFailures = 0;
      calls.refund = 0;
      calls.createOrder = 0;
      client.refundStatus = 'processed';
    },
  };
  return client;
}
