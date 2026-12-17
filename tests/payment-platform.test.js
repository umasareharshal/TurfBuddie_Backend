/**
 * Payments platform, offline parts: money helpers, the payment state machine, the purpose
 * registry and the Razorpay gateway adapter (against a fake SDK client, real HMACs).
 */
import { createHmac } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { RazorpayGateway } from '#src/modules/payments/gateways/razorpay.gateway.js';
import {
  GatewayError,
  InvalidWebhookError,
} from '#src/modules/payments/gateways/payment-gateway.js';
import { fromPaise, splitEqually, toPaise } from '#src/modules/payments/money.js';
import {
  PAYMENT_STATUS,
  assertTransition,
  canTransition,
} from '#src/modules/payments/payment.model.js';
import {
  getPurpose,
  registerPurpose,
  runHook,
  unregisterPurpose,
} from '#src/modules/payments/purposes.js';
import { addRefund, refundableBalance } from '#src/modules/payments/refund.service.js';

import { createFakeRazorpayClient } from './fixtures/fake-razorpay-client.js';

const hmac = (secret, payload) => createHmac('sha256', secret).update(payload).digest('hex');

describe('money', () => {
  it('converts rupees and paise', () => {
    expect(toPaise(812.18)).toBe(81_218);
    expect(toPaise('0.1')).toBe(10);
    expect(fromPaise(81_218)).toBe(812.18);
  });

  it('splits equally in whole rupees; the organizer pays the remainder', () => {
    expect(splitEqually(100_000, 3)).toEqual([33_400, 33_300, 33_300]);
    expect(splitEqually(81_218, 2)).toEqual([40_618, 40_600]);
    expect(splitEqually(50_000, 1)).toEqual([50_000]);
    for (const [total, n] of [
      [100_000, 3],
      [81_218, 7],
      [123_456, 10],
    ]) {
      const shares = splitEqually(total, n);
      expect(shares.reduce((a, b) => a + b)).toBe(total);
      expect(new Set(shares.slice(1)).size).toBeLessThanOrEqual(1);
      expect(shares[0]).toBeGreaterThanOrEqual(shares.at(-1));
    }
  });

  it('refuses fractional totals and empty groups', () => {
    expect(() => splitEqually(100.5, 2)).toThrow();
    expect(() => splitEqually(100, 0)).toThrow();
  });
});

describe('payment state machine', () => {
  const S = PAYMENT_STATUS;
  it('allows the documented transitions', () => {
    expect(canTransition(S.CREATED, S.FULFILLED)).toBe(true);
    expect(canTransition(S.CREATED, S.REJECTED)).toBe(true);
    expect(canTransition(S.EXPIRED, S.FULFILLED)).toBe(true); // paid late
    expect(canTransition(S.FULFILLED, S.PARTIALLY_REFUNDED)).toBe(true);
    expect(canTransition(S.REJECTED, S.REFUNDED)).toBe(true);
  });

  it('refuses everything else', () => {
    expect(canTransition(S.FULFILLED, S.CREATED)).toBe(false);
    expect(canTransition(S.REFUNDED, S.FULFILLED)).toBe(false);
    expect(canTransition(S.FAILED, S.FULFILLED)).toBe(false);
    expect(() => assertTransition(S.REFUNDED, S.FULFILLED)).toThrow(/cannot go/);
  });
});

describe('refund requests', () => {
  const paid = {
    id: 'p1',
    status: PAYMENT_STATUS.FULFILLED,
    amountPaise: 50_000,
    gatewayPaymentId: 'pay_1',
    refunds: [],
  };

  it('defaults to the full refundable amount', () => {
    const { refund, patch } = addRefund(paid, { reason: 'cancelled' });
    expect(refund).toMatchObject({ amountPaise: 50_000, status: 'requested', attempts: 0 });
    expect(patch.hasOpenRefund).toBe(true);
  });

  it('never refunds more than what is left', () => {
    const { patch } = addRefund(paid, { amountPaise: 30_000, reason: 'part' });
    const after = { ...paid, refunds: patch.refunds };
    expect(refundableBalance(after)).toBe(20_000);
    expect(() => addRefund(after, { amountPaise: 20_001, reason: 'x' })).toThrow(/20000/);
    // a refund that was given up does not count
    const gaveUp = { ...after, refunds: after.refunds.map((r) => ({ ...r, status: 'failed' })) };
    expect(refundableBalance(gaveUp)).toBe(50_000);
  });

  it('refuses unpaid payments', () => {
    expect(() =>
      addRefund({ ...paid, status: 'created', gatewayPaymentId: null }, { reason: 'x' }),
    ).toThrow(/not been paid/);
  });
});

describe('purpose registry', () => {
  it('requires fulfil and runs hooks without throwing', async () => {
    expect(() => registerPurpose('x_test', {})).toThrow(/fulfil/);
    registerPurpose('x_test', {
      fulfil: async () => ({ ok: true }),
      onExpired: async () => {
        throw new Error('boom');
      },
      getResult: async () => 42,
    });
    const errors = [];
    const log = { error: (obj) => errors.push(obj) };
    await expect(runHook('x_test', 'onExpired', [{}], log)).resolves.toBeUndefined();
    expect(errors).toHaveLength(1);
    await expect(runHook('x_test', 'getResult', [{}], log)).resolves.toBe(42);
    await expect(runHook('x_test', 'onFailed', [{}], log)).resolves.toBeUndefined();
    unregisterPurpose('x_test');
    expect(() => getPurpose('x_test')).toThrow(/No handler/);
  });
});

describe('RazorpayGateway', () => {
  const client = createFakeRazorpayClient();
  const gateway = new RazorpayGateway({
    keyId: 'rzp_test_unit',
    keySecret: 'unit-key-secret',
    webhookSecret: 'unit-webhook-secret',
    client,
  });

  it('creates auto-captured orders and normalizes payments', async () => {
    const order = await gateway.createOrder({
      amountPaise: 81_218,
      currency: 'INR',
      reference: 'payment-id-1',
      notes: { payment_id: 'payment-id-1', ignored: undefined },
    });
    expect(order).toMatchObject({ amountPaise: 81_218, currency: 'INR' });
    expect(client.orders_.get(order.gatewayOrderId)).toMatchObject({
      receipt: 'payment-id-1',
      notes: { payment_id: 'payment-id-1' },
    });
    expect(gateway.checkoutParams({ ...order })).toEqual({
      keyId: 'rzp_test_unit',
      orderId: order.gatewayOrderId,
      amount: 81_218,
      currency: 'INR',
    });

    const paid = client.pay(order.gatewayOrderId);
    const payment = await gateway.fetchPayment(paid.id);
    expect(payment).toMatchObject({
      id: paid.id,
      orderId: order.gatewayOrderId,
      status: 'captured',
      amountPaise: 81_218,
      method: 'upi',
    });
    expect(await gateway.listOrderPayments(order.gatewayOrderId)).toHaveLength(1);
  });

  it('checks the checkout signature over "order|payment"', () => {
    const signature = hmac('unit-key-secret', 'order_1|pay_1');
    const check = (o, p, s) =>
      gateway.verifyClientSignature({ gatewayOrderId: o, gatewayPaymentId: p, signature: s });
    expect(check('order_1', 'pay_1', signature)).toBe(true);
    expect(check('order_2', 'pay_1', signature)).toBe(false);
    expect(check('order_1', 'pay_1', 'nope')).toBe(false);
  });

  it('refunds with our refund key and finds it again', async () => {
    const order = await gateway.createOrder({
      amountPaise: 10_000,
      currency: 'INR',
      reference: 'r',
      notes: {},
    });
    const paid = client.pay(order.gatewayOrderId);
    const refund = await gateway.refund(paid.id, {
      amountPaise: 4_000,
      reason: 'test',
      refundKey: 'rf_key_1',
    });
    expect(refund).toMatchObject({ paymentId: paid.id, amountPaise: 4_000, status: 'processed' });
    const list = await gateway.listRefunds(paid.id);
    expect(list.map((r) => gateway.refundKeyOf(r))).toEqual(['rf_key_1']);
  });

  it('marks gateway outages retryable and refusals not', async () => {
    const order = await gateway.createOrder({
      amountPaise: 10_000,
      currency: 'INR',
      reference: 'r',
      notes: {},
    });
    const paid = client.pay(order.gatewayOrderId);
    client.failRefunds(1);
    const err = await gateway
      .refund(paid.id, { amountPaise: 100, reason: 'x', refundKey: 'k' })
      .catch((e) => e);
    expect(err).toBeInstanceOf(GatewayError);
    expect(err.retryable).toBe(true);
    const refused = await gateway.fetchPayment('pay_missing').catch((e) => e);
    expect(refused.retryable).toBe(false);
  });

  it('verifies and normalizes webhooks', () => {
    const body = Buffer.from(
      JSON.stringify({
        event: 'payment.captured',
        payload: {
          payment: {
            entity: { id: 'pay_9', order_id: 'order_9', amount: 500, status: 'captured' },
          },
        },
      }),
    );
    const headers = {
      'x-razorpay-signature': hmac('unit-webhook-secret', body),
      'x-razorpay-event-id': 'evt_1',
    };
    const event = gateway.parseWebhook(body, (name) => headers[name]);
    expect(event).toMatchObject({
      eventId: 'evt_1',
      type: 'payment.captured',
      payment: { id: 'pay_9', orderId: 'order_9', amountPaise: 500, status: 'captured' },
    });

    const forged = { ...headers, 'x-razorpay-signature': hmac('other', body) };
    expect(() => gateway.parseWebhook(body, (name) => forged[name])).toThrow(InvalidWebhookError);
  });

  it('maps unknown events to "other"', () => {
    const body = Buffer.from('{"event":"order.paid","payload":{}}');
    const sig = hmac('unit-webhook-secret', body);
    expect(gateway.parseWebhook(body, () => sig).type).toBe('other');
  });
});
