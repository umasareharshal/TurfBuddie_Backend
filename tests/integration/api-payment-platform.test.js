/**
 * Payments platform against DEV Firestore: prepare / checkout, status reads, webhooks (with event
 * dedupe), rejection -> automatic refund, refund retries, expiry and late captures by the job.
 *
 * The real RazorpayGateway runs against an in-memory Razorpay SDK (tests/fixtures), with real
 * HMAC signatures. A test handler is registered for the turf_booking purpose (no feature uses
 * the platform yet in this phase). Everything created is deleted afterwards.
 */
import { createHmac } from 'node:crypto';

import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { createFakeRazorpayClient } from '../fixtures/fake-razorpay-client.js';

const state = vi.hoisted(() => {
  process.env.RAZORPAY_KEY_ID = 'rzp_test_fake';
  process.env.RAZORPAY_KEY_SECRET = 'test-razorpay-key-secret';
  process.env.RAZORPAY_WEBHOOK_SECRET = 'test-razorpay-webhook-secret';
  return {
    fakeAuth: {
      async verifyIdToken(token) {
        const match = /^test:(admin|user):([^:]+)$/.exec(token);
        if (!match) throw Object.assign(new Error('bad'), { code: 'auth/argument-error' });
        return { uid: match[2], ...(match[1] === 'admin' && { admin: true }) };
      },
    },
  };
});

vi.mock('#src/infrastructure/firebase.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getAdminAuth: () => state.fakeAuth,
}));

const { createApp } = await import('#src/app.js');
const { COLLECTIONS, collection } = await import('#src/infrastructure/collections.js');
const { RazorpayGateway } = await import('#src/modules/payments/gateways/razorpay.gateway.js');
const { registerGateway, resetGateways } = await import('#src/modules/payments/gateways/index.js');
const { PAYMENT_PURPOSE } = await import('#src/modules/payments/payment.model.js');
const { paymentService } = await import('#src/modules/payments/payment.service.js');
const { paymentsRepository } = await import('#src/modules/payments/payments.repository.js');
const { paymentEventsRepository } =
  await import('#src/modules/payments/payment-events.repository.js');
const { reconcileService } = await import('#src/modules/payments/reconcile.service.js');
const { registerPurpose, unregisterPurpose } = await import('#src/modules/payments/purposes.js');

const PURPOSE = PAYMENT_PURPOSE.TURF_BOOKING;
const USER_UID = 'test-payplatform-user';
const USER = { Authorization: `Bearer test:user:${USER_UID}` };
const OTHER = { Authorization: 'Bearer test:user:test-payplatform-other' };
const ADMIN = { Authorization: 'Bearer test:admin:test-payplatform-admin' };

const rzp = createFakeRazorpayClient();
const app = createApp();
const created = new Set();
const eventIds = new Set();

/** What the test handler was asked to do; `decide` sets fulfil's answer. */
const handler = { calls: [], decide: () => ({ ok: true, result: { booked: true } }) };

const sign = (orderId, paymentId) =>
  createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
    .update(`${orderId}|${paymentId}`)
    .digest('hex');

let eventCounter = 0;
const webhook = (event, eventId = `evt_TESTPP${Date.now()}_${(eventCounter += 1)}`) => {
  eventIds.add(eventId);
  const body = JSON.stringify(event);
  return request(app)
    .post('/api/payments/webhooks/razorpay')
    .set('content-type', 'application/json')
    .set(
      'x-razorpay-signature',
      createHmac('sha256', process.env.RAZORPAY_WEBHOOK_SECRET).update(body).digest('hex'),
    )
    .set('x-razorpay-event-id', eventId)
    .send(body);
};
const capturedEvent = (entity) => ({
  event: 'payment.captured',
  payload: { payment: { entity } },
});

async function newPayment({ amountPaise = 81_218, expiresInMs = 30 * 60_000 } = {}) {
  const checkout = await paymentService.create({
    purpose: PURPOSE,
    referenceId: `test-ref-${Date.now()}`,
    userUid: USER_UID,
    amountPaise,
    breakdown: {
      basePaise: 80_000,
      platformFeePaise: 1_218,
      commissionPaise: 4_000,
      payeeSharePaise: 76_000,
      payee: { type: 'turf_owner', id: 'test-owner' },
    },
    expiresAt: new Date(Date.now() + expiresInMs),
  });
  created.add(checkout.paymentId);
  return checkout;
}

const load = (id) => paymentsRepository.findById(id);

beforeAll(() => {
  registerGateway(
    'razorpay',
    new RazorpayGateway({
      keyId: 'rzp_test_fake',
      keySecret: process.env.RAZORPAY_KEY_SECRET,
      webhookSecret: process.env.RAZORPAY_WEBHOOK_SECRET,
      client: rzp,
    }),
  );
  registerPurpose(PURPOSE, {
    async fulfil(payment) {
      handler.calls.push(['fulfil', payment.id]);
      return handler.decide(payment);
    },
    async onFulfilled(payment) {
      handler.calls.push(['onFulfilled', payment.id]);
    },
    async onRejected(payment, reason) {
      handler.calls.push(['onRejected', payment.id, reason]);
    },
    async onExpired(payment) {
      handler.calls.push(['onExpired', payment.id]);
    },
    async onFailed(payment) {
      handler.calls.push(['onFailed', payment.id]);
    },
    async getResult() {
      return { booked: true, repeated: true };
    },
  });
});

beforeEach(() => {
  handler.calls.length = 0;
  handler.decide = () => ({ ok: true, result: { booked: true } });
});

afterAll(async () => {
  unregisterPurpose(PURPOSE);
  resetGateways();
  for (const id of created) {
    await collection(COLLECTIONS.PAYMENTS).doc(id).delete();
    const ledger = await collection(COLLECTIONS.LEDGER_ENTRIES).where('paymentId', '==', id).get();
    for (const doc of ledger.docs) await doc.ref.delete();
  }
  for (const id of eventIds) {
    await collection(COLLECTIONS.PAYMENT_EVENTS).doc(`razorpay_${id}`).delete();
  }
});

describe('checkout and verify', () => {
  it('creates the payment and the gateway order together', async () => {
    const checkout = await newPayment();
    expect(checkout).toMatchObject({
      gateway: 'razorpay',
      amountPaise: 81_218,
      currency: 'INR',
      checkout: { keyId: 'rzp_test_fake', amount: 81_218 },
    });
    const stored = await load(checkout.paymentId);
    expect(stored).toMatchObject({
      status: 'created',
      gatewayOrderId: checkout.checkout.orderId,
      userUid: USER_UID,
    });
    expect(rzp.orders_.get(checkout.checkout.orderId).notes).toMatchObject({
      payment_id: checkout.paymentId,
    });
  });

  it('the webhook fulfils once; repeats and status reads change nothing', async () => {
    const { paymentId, checkout } = await newPayment();
    const paid = rzp.pay(checkout.orderId);

    const first = await webhook(capturedEvent(paid));
    expect(first.status).toBe(200);
    expect(first.body.data).toEqual({ type: 'payment.captured', status: 'fulfilled' });

    const read = await request(app).get(`/api/payments/${paymentId}`).set(USER);
    expect(read.body.data).toMatchObject({
      payment: { id: paymentId, status: 'fulfilled' },
      result: { repeated: true },
    });
    const again = await webhook(capturedEvent(paid)); // another event id, same capture
    expect(again.status).toBe(200);

    expect(handler.calls.filter(([name]) => name === 'fulfil')).toHaveLength(1);
    expect(handler.calls.filter(([name]) => name === 'onFulfilled')).toHaveLength(1);

    const ledger = await collection(COLLECTIONS.LEDGER_ENTRIES)
      .where('paymentId', '==', paymentId)
      .get();
    const byAccount = Object.fromEntries(
      ledger.docs.map((d) => [d.data().account, d.data().amountPaise]),
    );
    expect(byAccount).toEqual({
      customer: 81_218,
      platform_fee: 1_218,
      commission: 4_000,
      'payee:turf_owner:test-owner': 76_000,
    });
  });

  it('there is no verify endpoint: apps cannot complete a payment', async () => {
    const { paymentId, checkout } = await newPayment();
    const paid = rzp.pay(checkout.orderId);
    const res = await request(app)
      .post(`/api/payments/${paymentId}/verify`)
      .send({ gatewayPaymentId: paid.id, signature: sign(checkout.orderId, paid.id) });
    expect(res.status).toBe(404);
    expect((await load(paymentId)).status).toBe('created');
  });

  it('webhook lost: the status read asks the gateway (throttled) and fulfils', async () => {
    const { paymentId, checkout } = await newPayment();
    rzp.pay(checkout.orderId); // paid; no webhook
    const read = await request(app).get(`/api/payments/${paymentId}`).set(USER);
    expect(read.body.data.payment.status).toBe('fulfilled');
    const stored = await load(paymentId);
    expect(stored.status).toBe('fulfilled');
    expect(stored.gatewayCheckedAt).toEqual(expect.any(Date));
    expect(handler.calls.filter(([name]) => name === 'fulfil')).toHaveLength(1);
  });

  it('shows a payment to its payer and admins only', async () => {
    const { paymentId } = await newPayment();
    expect((await request(app).get(`/api/payments/${paymentId}`).set(USER)).status).toBe(200);
    expect((await request(app).get(`/api/payments/${paymentId}`).set(ADMIN)).status).toBe(200);
    expect((await request(app).get(`/api/payments/${paymentId}`).set(OTHER)).status).toBe(403);
  });
});

describe('webhooks', () => {
  it('fulfils a payment (the only way a payment is completed)', async () => {
    const { paymentId, checkout } = await newPayment();
    const paid = rzp.pay(checkout.orderId);
    const res = await webhook(capturedEvent(paid));
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ type: 'payment.captured', status: 'fulfilled' });
    expect((await load(paymentId)).status).toBe('fulfilled');
  });

  it('processes a redelivered event once', async () => {
    const { checkout } = await newPayment();
    const paid = rzp.pay(checkout.orderId);
    const eventId = `evt_TESTPP_dup_${Date.now()}`;
    await webhook(capturedEvent(paid), eventId);
    const again = await webhook(capturedEvent(paid), eventId);
    expect(again.body.data.status).toBe('duplicate');
    expect(handler.calls.filter(([name]) => name === 'fulfil')).toHaveLength(1);
  });

  it('answers 409 while another delivery of the event is being processed', async () => {
    const { paymentId, checkout } = await newPayment();
    const paid = rzp.pay(checkout.orderId);
    const eventId = `evt_TESTPP_busy_${Date.now()}`;
    eventIds.add(eventId);
    expect(
      await paymentEventsRepository.claim('razorpay', eventId, { type: 'payment.captured' }),
    ).toBe('claimed');
    const busy = await webhook(capturedEvent(paid), eventId);
    expect(busy.status).toBe(409);
    expect((await load(paymentId)).status).toBe('created');

    await paymentEventsRepository.finish('razorpay', eventId, { status: 'failed' });
    const retry = await webhook(capturedEvent(paid), eventId);
    expect(retry.body.data.status).toBe('fulfilled');
  });

  it('rejects a forged webhook', async () => {
    const res = await request(app)
      .post('/api/payments/webhooks/razorpay')
      .set('content-type', 'application/json')
      .set('x-razorpay-signature', '0'.repeat(64))
      .send(JSON.stringify(capturedEvent({ id: 'pay_x', order_id: 'order_x' })));
    expect(res.status).toBe(400);
  });

  it('records failed attempts without closing the payment', async () => {
    const { paymentId, checkout } = await newPayment();
    const failed = rzp.pay(checkout.orderId, { status: 'failed', errorReason: 'Bank declined' });
    await webhook({ event: 'payment.failed', payload: { payment: { entity: failed } } });
    const stored = await load(paymentId);
    expect(stored.status).toBe('created');
    expect(stored.failedAttempts).toMatchObject([{ gatewayPaymentId: failed.id }]);
    expect(handler.calls).toContainEqual(['onFailed', paymentId]);
  });
});

describe('automatic refunds', () => {
  it('refunds in full when the purpose rejects the payment', async () => {
    handler.decide = () => ({ reject: 'slot no longer available' });
    const { paymentId, checkout } = await newPayment();
    const paid = rzp.pay(checkout.orderId);
    await webhook(capturedEvent(paid));

    const stored = await load(paymentId);
    expect(stored).toMatchObject({
      status: 'refunded',
      rejectReason: 'slot no longer available',
      refundedPaise: 81_218,
      hasOpenRefund: false,
    });
    expect(stored.refunds).toMatchObject([{ status: 'processed', amountPaise: 81_218 }]);
    expect(rzp.payments_.get(paid.id).status).toBe('refunded');
    expect(handler.calls).toContainEqual(['onRejected', paymentId, 'slot no longer available']);
  });

  it('refunds a payment whose amount does not match the order', async () => {
    const { paymentId, checkout } = await newPayment();
    const paid = rzp.pay(checkout.orderId, { amount: 100 });
    await webhook(capturedEvent(paid));
    expect(await load(paymentId)).toMatchObject({
      status: 'refunded',
      rejectReason: 'Paid amount does not match the order',
    });
    expect(handler.calls.filter(([name]) => name === 'fulfil')).toHaveLength(0);
  });

  it('refunds a second payment on the same order', async () => {
    const { paymentId, checkout } = await newPayment();
    const first = rzp.pay(checkout.orderId);
    const second = rzp.pay(checkout.orderId);
    await webhook(capturedEvent(first));
    await webhook(capturedEvent(second));
    const stored = await load(paymentId);
    expect(stored).toMatchObject({ status: 'fulfilled', gatewayPaymentId: first.id });
    expect(stored.refunds).toMatchObject([
      { gatewayPaymentId: second.id, status: 'processed', reason: 'Paid twice for the same order' },
    ]);
  });

  it('keeps retrying a refund while the gateway is down, then completes it', async () => {
    handler.decide = () => ({ reject: 'tournament full' });
    const { paymentId, checkout } = await newPayment();
    const paid = rzp.pay(checkout.orderId);
    rzp.failRefunds(2);
    await webhook(capturedEvent(paid));

    let stored = await load(paymentId);
    expect(stored).toMatchObject({ status: 'rejected', hasOpenRefund: true });
    expect(stored.refunds[0]).toMatchObject({ status: 'requested', attempts: 1 });

    // Not due yet: the job leaves it alone.
    await reconcileService.runDueJobs({ now: new Date() });
    expect((await load(paymentId)).refunds[0].attempts).toBe(1);

    await reconcileService.runDueJobs({ now: new Date(Date.now() + 2 * 60_000) }); // fails again
    await reconcileService.runDueJobs({ now: new Date(Date.now() + 10 * 60_000) }); // succeeds
    stored = await load(paymentId);
    expect(stored).toMatchObject({ status: 'refunded', hasOpenRefund: false });
    expect(stored.refunds[0]).toMatchObject({ status: 'processed', attempts: 3 });
  });

  it('completes a pending refund from the refund.processed webhook', async () => {
    handler.decide = () => ({ reject: 'group expired' });
    rzp.refundStatus = 'pending';
    const { paymentId, checkout } = await newPayment();
    const paid = rzp.pay(checkout.orderId);
    await webhook(capturedEvent(paid));
    rzp.refundStatus = 'processed';

    let stored = await load(paymentId);
    expect(stored.refunds[0].status).toBe('initiated');
    const gatewayRefund = rzp.refunds_.get(stored.refunds[0].gatewayRefundId);
    await webhook({
      event: 'refund.processed',
      payload: { refund: { entity: { ...gatewayRefund, status: 'processed' } } },
    });
    stored = await load(paymentId);
    expect(stored).toMatchObject({ status: 'refunded', refundedPaise: 81_218 });
  });
});

describe('expiry job', () => {
  it('expires an unpaid payment and releases its hold', async () => {
    const { paymentId } = await newPayment({ expiresInMs: 60_000 });
    const later = new Date(Date.now() + 2 * 60_000);
    await reconcileService.runDueJobs({ now: later });
    expect((await load(paymentId)).status).toBe('expired');
    expect(handler.calls).toContainEqual(['onExpired', paymentId]);
  });

  it('processes a capture the webhook missed instead of expiring it', async () => {
    const { paymentId, checkout } = await newPayment({ expiresInMs: 60_000 });
    rzp.pay(checkout.orderId); // no webhook, no verify (app closed)
    await reconcileService.runDueJobs({ now: new Date(Date.now() + 2 * 60_000) });
    expect((await load(paymentId)).status).toBe('fulfilled');
    expect(handler.calls).not.toContainEqual(['onExpired', paymentId]);
  });

  it('still accepts money that arrives after expiry', async () => {
    const { paymentId, checkout } = await newPayment({ expiresInMs: 60_000 });
    await reconcileService.runDueJobs({ now: new Date(Date.now() + 2 * 60_000) });
    expect((await load(paymentId)).status).toBe('expired');
    handler.decide = () => ({ reject: 'hold released' });
    await webhook(capturedEvent(rzp.pay(checkout.orderId)));
    expect((await load(paymentId)).status).toBe('refunded');
  });
});
