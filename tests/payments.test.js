import { createHmac } from 'node:crypto';

import { describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env.RAZORPAY_KEY_SECRET = 'unit-key-secret';
  process.env.RAZORPAY_WEBHOOK_SECRET = 'unit-webhook-secret';
});

const { priceBooking, splitShares } = await import('#src/modules/payments/pricing.js');
const { RazorpayGateway } = await import('#src/modules/payments/gateways/razorpay.gateway.js');
const { InvalidWebhookError } = await import('#src/modules/payments/gateways/payment-gateway.js');

const hmac = (secret, payload) => createHmac('sha256', secret).update(payload).digest('hex');

describe('priceBooking (web app formula)', () => {
  it('adds a 1.5% platform fee on one slot price', () => {
    expect(priceBooking({ slotPrice: 800, slotCount: 2 })).toMatchObject({
      basePrice: 1600,
      loyaltyDiscount: 0,
      platformFee: 12,
      total: 1612,
      perSlot: { price: 806, commission: 40.3, payout: 765.7 },
    });
  });

  it('gives ₹1 per 2 points and redeems only the points used', () => {
    const p = priceBooking({
      slotPrice: 800,
      slotCount: 1,
      redeemPoints: true,
      pointsBalance: 125,
    });
    expect(p).toMatchObject({ loyaltyDiscount: 62, pointsToRedeem: 124, total: 750 });
  });

  it('caps the discount at the base price and ignores points unless redeeming', () => {
    const big = priceBooking({
      slotPrice: 500,
      slotCount: 1,
      redeemPoints: true,
      pointsBalance: 5000,
    });
    expect(big).toMatchObject({ loyaltyDiscount: 500, pointsToRedeem: 1000, total: 7.5 });
    const off = priceBooking({ slotPrice: 500, slotCount: 1, pointsBalance: 5000 });
    expect(off.loyaltyDiscount).toBe(0);
  });
});

describe('splitShares', () => {
  it('splits evenly and gives the remainder to the organizer', () => {
    expect(splitShares(812, 2)).toEqual([406, 406]);
    expect(splitShares(1000, 3)).toEqual([334, 333, 333]);
    expect(splitShares(1000, 3).reduce((a, b) => a + b)).toBe(1000);
  });
});

describe('Razorpay signatures (configured secrets)', () => {
  const gateway = new RazorpayGateway();

  it('checks the checkout signature over "order|payment"', () => {
    const signature = hmac('unit-key-secret', 'order_1|pay_1');
    const check = (gatewayOrderId, sig) =>
      gateway.verifyClientSignature({ gatewayOrderId, gatewayPaymentId: 'pay_1', signature: sig });
    expect(check('order_1', signature)).toBe(true);
    expect(check('order_2', signature)).toBe(false);
    expect(check('order_1', 'nope')).toBe(false);
  });

  it('checks the webhook signature over the raw body', () => {
    const body = Buffer.from('{"event":"payment.captured"}');
    const header = (sig) => (name) => (name === 'x-razorpay-signature' ? sig : undefined);
    expect(gateway.parseWebhook(body, header(hmac('unit-webhook-secret', body))).type).toBe(
      'payment.captured',
    );
    expect(() => gateway.parseWebhook(body, header(hmac('other', body)))).toThrow(
      InvalidWebhookError,
    );
  });
});
