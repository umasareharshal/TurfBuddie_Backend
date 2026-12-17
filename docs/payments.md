# Payments platform

How money moves through the backend, for developers adding or changing a paid feature.
Code lives in [src/modules/payments/](../src/modules/payments/).

## Who uses what

| Feature                                  | How it is paid                                                               | Refunds                                     |
| ---------------------------------------- | ---------------------------------------------------------------------------- | ------------------------------------------- |
| Turf bookings (FULL, SPLIT, group links) | Orders API engine ([orders-api.md](orders-api.md)), on the gateway interface | The order engine (`refunds.js`, per share)  |
| Tournament registration                  | Payments platform, purpose `tournament_registration`                         | Refund engine                               |
| Coaching trial                           | Payments platform, purpose `coaching_trial`                                  | Refund engine                               |
| Coaching plan                            | Payments platform, purpose `coaching_plan`                                   | Refund engine; taken from the coach's share |
| Coach and turf owner payouts             | By hand: the ledger and plan payments record what is owed                    | Recovered by hand when already paid         |

Every feature talks to Razorpay only through the gateway interface, so another gateway can be
added without touching the features:

- **`PaymentGateway`** ([gateways/payment-gateway.js](../src/modules/payments/gateways/payment-gateway.js)):
  orders, Checkout signature, payments, capture, refunds, payment links, webhook parsing. Get it
  with `getGateway()` (the configured `PAYMENT_PROVIDER`) or `getGateway(payment.gateway)`.

It has one implementation, `razorpay.gateway.js`, built on the raw API in
`gateways/razorpay.api.js`. Nothing else imports the raw API.

Payouts (coaches, turf owners) are made by hand for now; Razorpay Route was removed. An
automatic payout provider can be brought back from git history (commit d0afc1d) when needed.
All amounts are integer paise (`money.js`: `toPaise`, `fromPaise`, `splitEqually`).

## A payment on the platform

`payments/{paymentId}`: one payment attempt. The feature's own record shares the same id
(trial id, plan payment id, registration id), so either can be found from the other.

```
created ──captured, fulfil ok──▶ fulfilled ──refund──▶ partially_refunded / refunded
   │   └─captured, fulfil said no─▶ rejected (refunded in full, automatically)
   ├─gateway order failed──▶ failed
   └─not paid in time──▶ expired
```

1. **Prepare** (inside the feature's own transaction): `paymentService.prepare(input, { tx, id })`
   writes the payment next to the feature's record, so both exist or neither does.
2. **Open checkout** (after the commit): `paymentService.openCheckout(id)` creates the gateway
   order. If the gateway fails, the payment becomes `failed`, the purpose's `onExpired` releases
   what was held, and the request answers 502.
3. **Capture** (server side only; apps never report a payment): the Razorpay webhook arrives,
   or a status read finds the capture at the gateway, or the payments job does. All three call
   `handleCapture`, which is idempotent.
   The app, after Checkout closes, polls `GET /api/payments/:paymentId` (the payer's login)
   every 2-3 s until `payment.status` is final. While the payment is `created`, that read asks
   the gateway directly (at most once per 10 s per payment,
   [payment-status.service.js](../src/modules/payments/payment-status.service.js)), so a late or
   lost webhook never leaves the customer waiting; past `expiresAt` with nothing paid, the read
   expires the payment. A gateway error never fails the read.
4. **Fulfil**: in one transaction, the purpose's `fulfil` grants what was bought, or returns
   `{ reject: reason }` (place taken, tournament full...). A rejected payment is refunded in full
   by the refund engine.

### Purposes

A feature registers a handler once ([purposes.js](../src/modules/payments/purposes.js)) and
imports it from [payment-purposes.js](../src/modules/payment-purposes.js), so the API and the
jobs know it:

| Hook              | When                                              | Must                                                         |
| ----------------- | ------------------------------------------------- | ------------------------------------------------------------ |
| `fulfil`          | inside the capture transaction                    | read before writing; return `{ ok, result }` or `{ reject }` |
| `onFulfilled`     | after the commit                                  | notifications, payouts                                       |
| `onRejected`      | after a rejection                                 | tell the customer about the refund                           |
| `onExpired`       | never paid, or the gateway order failed           | release holds                                                |
| `onFailed`        | a payment attempt failed (the customer may retry) | optional notice                                              |
| `onRefundUpdated` | a refund changed status                           | mirror it on the feature's record                            |
| `getResult`       | a status read of a fulfilled payment              | the same `result` as `fulfil`                                |

### Refunds

`refundService.refund(paymentId, { amountPaise, reason, initiatedBy })` writes the refund on
the payment first, then asks the gateway with an idempotency key, so a crash never refunds
twice. A gateway error leaves the refund `failed` with a next attempt time; the payments job
retries it with backoff and checks `processed` / `failed` with the gateway when a webhook is lost.

### Ledger

`ledgerEntries` is an append-only journal in paise with deterministic ids. Platform payments
write it from their `breakdown` (customer, commission, platform fee, `payee:<type>:<id>`);
orders write it with every order change. Refunds and reversals add opposite entries.

## Webhooks

`POST /api/payments/webhooks/razorpay` and `POST /api/payment/webhook` (the URL set in the
Razorpay dashboard) share one handler, [webhook.service.js](../src/modules/payments/webhook.service.js):

One URL serves every feature: the `payments` document found for the event names its purpose,
and that feature's handler does the work (tournaments:
[tournament-payments.js](../src/modules/tournaments/tournament-payments.js)). Razorpay sends
every subscribed event to every webhook URL, so separate URLs per feature would not separate
anything.

1. the gateway checks the signature and normalizes the event (bad signature: 400);
2. the event id is claimed in `paymentEvents`:

   | Claim                          | Answer                                                      |
   | ------------------------------ | ----------------------------------------------------------- |
   | new, or failed before          | process it                                                  |
   | processed (or rejected) before | 200 `duplicate`                                             |
   | being processed right now      | 409, so Razorpay delivers it again (in case that one fails) |

3. routing: `payment.captured` / `payment.failed` with a `payments` document go to the platform
   (`payment.captured` counts as proof of capture even if the payment now says refunded),
   `payment.authorized` for one is acknowledged (`awaiting_capture`: platform orders capture
   automatically), `refund.*` go to the refund engine. Everything else goes to
   [payment-webhook.service.js](../src/modules/payments/payment-webhook.service.js): Orders API
   events, tournament payments of the old web app (no notes, a `pendingRegistrations` document),
   and payments for retired checkouts (`booking`, `split`, and `trial` / `coaching_plan` orders
   from before the platform), which are refunded in full.

4. result: 200. A temporary error (database, gateway, bug) marks the claim `failed` and answers
   500, so Razorpay retries. An event that can never succeed (a client error) answers 200 and is
   marked `rejected` with the reason in `paymentEvents`, for an admin: retrying it for a day
   would change nothing and repeated failures can get the webhook disabled.

Razorpay dashboard (test and live mode each): URL `https://<backend-domain>/api/payments/webhooks/razorpay`,
secret = `RAZORPAY_WEBHOOK_SECRET`, events `payment.authorized`, `payment.captured`,
`payment.failed`, `refund.processed`, `refund.failed`, and for turf group bookings
`payment_link.paid`, `payment_link.expired`, `payment_link.cancelled`.

## Jobs

`npm run payments:jobs` must run every 5 minutes (it is not scheduled anywhere yet). It expires
unpaid payments after asking the gateway (a capture whose webhook was lost is processed, not
expired), and retries or checks refunds.

## Holding what is being paid for

Every feature holds the place being paid for until the payment's `expiresAt`, so the last place
can never be sold twice, and an expired hold simply stops counting (nothing to clean up when a
checkout is abandoned):

| Feature    | What is held                       | Where                                                           |
| ---------- | ---------------------------------- | --------------------------------------------------------------- |
| Turf       | the slot                           | the order's `holdExpiresAt` (orders engine)                     |
| Tournament | a seat (`slotsLeft` counts it)     | `tournaments/{id}.holds.{registrationId}` (tournament-seats.js) |
| Trial      | the coach's time                   | the trial's `holdExpiresAt`                                     |
| Plan       | a place in the batch (`seatsLeft`) | the enrollment's `holdExpiresAt`                                |

A payment that arrives after its hold ran out is still processed: fulfilled if the place is
free, otherwise refunded in full. For a trial "free" also means the coach has no class then and
the customer has not booked another trial with the coach meanwhile (one trial per coach).

**Double tap.** Booking again while the first booking is unpaid and its hold is running returns
the same booking and order (tournament: the same registration; trial: the same time, otherwise
409 until it is paid or cancelled), so one customer never holds two places or pays twice.

**Cancel.** Razorpay sends nothing when the customer closes Checkout, so the app calls
`POST /api/payments/:paymentId/cancel` (the payer's login) when Checkout is closed or fails
without a payment. The hold is released at once (the payment becomes `expired` with
`cancelledAt`; the purpose's `onExpired` frees the seat / time / place), so others can book.
Closing Checkout does not prove nothing was paid, so Razorpay is asked first: a captured payment
is completed instead (the answer shows `fulfilled`), one still `authorized` answers 409 (keep
polling), and if Razorpay cannot be asked nothing is cancelled (502; the hold still ends at
`expiresAt`). Cancelling twice is harmless. Razorpay orders cannot be closed, so a payment that
still arrives later is processed like any late payment.

## Still to remove

The old web app still creates tournament registrations in production (`pendingRegistrations`
without notes, confirmed by `confirmRegistration`). Remove that path, and the `tournament` case
in `payment-webhook.service.js`, once the web app is switched off.

## Tests

- Unit: [tests/payment-platform.test.js](../tests/payment-platform.test.js) (state machine,
  money, the gateway adapter with real HMACs).
- Integration on DEV: register the real `RazorpayGateway` on the in-memory SDK
  ([tests/fixtures/fake-razorpay-client.js](../tests/fixtures/fake-razorpay-client.js)) with
  `registerGateway('razorpay', ...)` **inside `beforeAll`** (at module top level Vitest cannot
  find its runner), pay with `rzp.pay(orderId)` and send signed webhooks.
