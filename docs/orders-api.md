# Orders API: FULL and SPLIT payments

This API turns the player's cart into a paid booking through Razorpay.
It supports two payment modes:

- **FULL**: the player pays the whole amount, and Razorpay captures it automatically.
- **SPLIT**: the organizer and their teammates each pay a share. The organizer's share is captured as soon as they pay; teammates pay by Payment Link (captured at once) or, on the older pay page, by Checkout (authorized, captured once everyone has paid). The booking is confirmed only when every share is paid in time.

The API also covers status-checked refunds and the expiry of the `BOOKING_HOLD_MINUTES` hold.

**Group bookings** (`POST /api/orders/group`) are SPLIT orders in which every member pays their own Razorpay Payment Link, all or nothing within the deadline.
They are documented in [group-bookings.md](group-bookings.md).

## Where the code is

| Concern                                                       | File                                                                                                                |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| Routes `/api/orders`                                          | `src/modules/orders/orders.routes.js`                                                                               |
| Request schemas                                               | `src/modules/orders/orders.schema.js`                                                                               |
| Create, read (asks Razorpay), cancel                          | `src/modules/orders/orders.service.js`                                                                              |
| State machine (authorize, capture, fail, refund, close)       | `src/modules/orders/order-lifecycle.js`                                                                             |
| Expiry sweep (background and lazy)                            | `src/modules/orders/order-expiry.js`                                                                                |
| `orders` document, statuses, write schemas                    | `src/modules/orders/order.model.js`, `orders.repository.js`                                                         |
| Razorpay webhook: signature and event-id dedupe, then routing | `src/modules/payments/webhook.service.js` (`paymentEvents`), `payment-webhook.service.js`                           |
| Ledger entries (money in, owner payout, commission, refunds)  | `src/modules/orders/order-ledger.js`, written with each order change by `saveOrder` in `order-lifecycle.js`         |
| Gateway (`capture` mode, `capturePayment`, refund `speed`)    | `getGateway()` (`src/modules/payments/gateways/`)                                                                   |
| Pricing (shared with the cart) and paise-exact split          | `src/modules/payments/discounts.js`, `pricing.js` (`splitSharesPaise`)                                              |
| Point and coupon reservations (`order_<orderId>`)             | `src/modules/payments/holds.js`                                                                                     |
| Background sweep start                                        | `src/server.js`                                                                                                     |
| Lazy expiry on reads                                          | `GET /api/cart` (`cart.routes.js`), `GET /api/turfs/:id/bookings` (`turfs.service.js`), and `GET /api/orders[/:id]` |

The cart (`carts/{uid}`) stores only the selection.
`POST /api/orders` prices it again with the same `discounts.quote()` that the cart preview uses, so the amount charged is the amount shown.
The older `/api/split-payment/*` routes still work unchanged.

## Ledger

Every order change that moves money also writes `ledgerEntries` (in paise) in the same transaction, next to the payments platform's entries:

| When                        | Account                                | Amount                                                      |
| --------------------------- | -------------------------------------- | ----------------------------------------------------------- |
| A share is captured         | `customer`                             | + the captured amount                                       |
| The order is confirmed      | `payee:turf:<turfId>` and `commission` | + the bookings' payouts; + the rest (platform fee included) |
| A confirmed order is closed | `payee:turf:<turfId>` and `commission` | the two entries above, reversed                             |
| A share's refund processed  | `customer`                             | − the refunded amount                                       |

Entry ids are deterministic (`order_<orderId>_…`), so a retried transaction or a repeated webhook writes nothing new. `purpose` is `turf_booking` (FULL) or `split_share` (SPLIT).

## Statuses

Statuses are stored in lower case, like every other status in this database.
In API responses, `paymentMode` is `FULL` or `SPLIT`.

| Order status       | Meaning                                                                                       |
| ------------------ | --------------------------------------------------------------------------------------------- |
| `pending_payment`  | A FULL order is waiting for payment. The slots are held.                                      |
| `pending_split`    | A SPLIT order is waiting for every share to be authorized and captured.                       |
| `failed`           | The last attempt on a FULL order failed. The player can retry until `holdExpiresAt`.          |
| `confirmed`        | The order is paid. The bookings are confirmed, and points and the coupon are settled.         |
| `cancelled`        | The order was cancelled before any money was captured.                                        |
| `expired`          | `holdExpiresAt` passed without a completed payment.                                           |
| `refund_initiated` | Captured money is being refunded (after a cancel, an expiry, a slot clash or a late payment). |
| `refunded`         | Razorpay has processed every refund (`refund.processed`).                                     |

| Share status           | Meaning                                                                                                                                                     |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pending`              | Not paid yet.                                                                                                                                               |
| `authorized`           | Paid but not captured. This applies to SPLIT, and briefly to FULL before the automatic capture.                                                             |
| `captured`             | The money has been taken.                                                                                                                                   |
| `failed`               | The last attempt failed. A retry on the same Razorpay order is allowed.                                                                                     |
| `cancelled`, `expired` | The order was closed. An authorized payment is listed in `uncapturedPaymentIds` and is captured and refunded at once (see "Releasing authorized payments"). |

Refunds are tracked for each share in `refundId` and `refundStatus` (`initiated`, `processed` or `failed`).

## Flows

### Create: `POST /api/orders`

The server takes these steps:

1. Read the caller's cart. If it is missing, return 404. If it has expired, return 410.
2. Check that `cartId` and `userUid`, when sent, match the token. Otherwise, return 403.
3. A repeat of the same FULL checkout (same slots and discount choices, hold still running: a double tap, a retry, the app reopened) returns the **same** order and `checkout` with `resumed: true`. No second Razorpay order is made. Two taps at the same moment get the same order too.
   An unpaid FULL order of the player's for some of these slots with another selection or discount is replaced: Razorpay is asked first (paid -> 409 "You have already paid for these slots", authorizing -> 409, unreachable -> 502), otherwise it is cancelled.
   A SPLIT already collecting for the same slots answers 409 (`details.orderId`).
4. Price the cart on the server. The coupon is applied first, then the points (2 points = ₹1), then the `PLATFORM_FEE_RATE` fee.
5. Create the Razorpay orders:
   - **FULL**: one order with `payment_capture: 1`.
   - **SPLIT**: one order per person with `payment: { capture: "manual", capture_options: { manual_expiry_period } }`.
     `manual_expiry_period` is `RAZORPAY_MANUAL_CAPTURE_EXPIRY_MINUTES`, which defaults to the hold plus 10, so 40 minutes.
6. Run one transaction that re-checks the slots, writes the order, and **reserves** the points and coupon.
   It also writes `pending` slot holds (`orderId`, `holdExpiresAt`) for FULL and SPLIT, so nobody else can pay for the slots for `BOOKING_HOLD_MINUTES`.
   The app frees them at once by calling cancel when Checkout is closed or fails; otherwise they stop blocking at `holdExpiresAt`.
   The slot is checked again when the payment is confirmed; if the hold ran out and someone else booked meanwhile, the payment is refunded automatically.
   Nothing is deducted or redeemed at this step.

For SPLIT, each teammate pays an equal whole-rupee share, and the organizer pays the rest, paise included.
For example, ₹1117 split two ways is ₹559 for the organizer and ₹558 for the teammate.
₹1016.50 split two ways is ₹508.50 and ₹508.
The shares always add up to `amountPaise`.

### Payment success

There is no verify call: only Razorpay's data completes a payment.
The app polls `GET /api/orders/:orderId` (teammates: `GET /api/orders/split/:splitGroupId`) every 2 to 3 seconds until the status is final.
While the order is unpaid, that read asks Razorpay itself (at most every 10 seconds per order; group bookings every 30), so a late or lost webhook never leaves the player waiting.

**FULL.**
`payment.captured` (webhook) or the status read finding a captured payment confirms the order.
Whichever comes first wins; the other has no further effect.
In one transaction, the server:

- turns the holds into `confirmed` bookings
- deducts the reserved points
- redeems the coupon (`couponRedemptions/order_<id>`)
- credits 25 points per slot, as the old checkout did
- sets `status = confirmed`

After the transaction, it clears the cart and sends the WhatsApp confirmations.

**SPLIT: starting.**
`POST /api/orders` with `paymentMode: "SPLIT"` holds the slots for `BOOKING_HOLD_MINUTES` (30) at once and creates:

- for the **organizer**: an **auto-capture** Razorpay order, paid in the app with Razorpay Checkout (captured by Razorpay as soon as the payment succeeds);
- for each **teammate**: their own Razorpay Payment Link for exactly their share, expiring with the hold (captured by Razorpay when paid). It is sent to them by WhatsApp and email straight away (`split_invite`), and it is the only link in the message. The organizer gets a summary without a link. Razorpay's own SMS / email for the link stays off (`RAZORPAY_PAYMENT_LINK_NOTIFY=false`).

Members pay in any order: nobody waits for the organizer. When the last payment arrives in time (the organizer's, or a teammate's link), the booking is confirmed. A payment made after the deadline (a link, or the organizer's, judged by Razorpay's payment time; the share is marked `paidLate`) never counts: the order expires and everyone who paid is refunded. On cancel or expiry the unpaid links are cancelled and every captured payment (paid links, the organizer's share) is refunded. If Razorpay cannot create a link, the answer is 502 and nothing is held.
The cart stays while the slots are held (its `expiresAt` is moved to `captureExpiresAt`). `GET /api/cart` then shows the order in `pendingOrder` (`orderId`, `paymentMode`, `status`, `amount`, `holdExpiresAt`, and for a split `split: { splitGroupId, splitLink, splitCount, paidCount, members[] }`), does not report the player's own hold as taken, and has `canCheckout: false` while a split is collecting. The cart is cleared when the booking is confirmed.
WhatsApp and email go out only with `SPLIT_PAYMENT_DELIVERY=send` (the default). `log` is a dry run: nothing is sent and each message is only written to the log (`... NOT SENT (SPLIT_PAYMENT_DELIVERY=log)`).

**SPLIT: paying.**
Each `payment.authorized` event (or the pay page read finding an authorized payment) marks only that share `authorized` and stores the payment id and the amount.
Nothing is captured, and nothing is deducted.
When every share is authorized within the hold, the server takes these steps:

1. It claims the capture (`captureState = in_progress`). This blocks a concurrent cancel. The slot holds are extended to `captureExpiresAt`, so nobody else can book the slots while the captures (and their retries) run.
2. It calls `POST /v1/payments/{id}/capture` for each share, with 3 attempts per share.
3. When every share is captured, it confirms the order exactly as for FULL. Points are not credited for a split booking, which matches the old split payments.

If some captures fail, `captureState` becomes `partial` and the log shows the `SPLIT CAPTURE INCOMPLETE` error.
The sweeper retries until `captureExpiresAt`.
After that, the order expires, captured shares are refunded, and authorized shares are left for Razorpay to void.

If a slot was taken by someone else when the order is confirmed (FULL or SPLIT; only possible after the hold ran out), the captured money is refunded, and the order becomes `refund_initiated` with `cancelReason: "slot no longer available"`. The player is told on WhatsApp and email.

### Payment failed: `payment.failed`

The server marks the share `failed` and stores `failureReason` from `error_description` and `error_reason`.
For FULL, the order becomes `failed`.
The server does not refund anything and does not call Razorpay.
The reserved points and coupon and the slot hold stay, so a retry can still confirm the order.

### Cancel: `DELETE /api/orders/:id` (or `POST /api/orders/:id/cancel`)

Only the owner (or an admin) can cancel an order.
The app calls this when Razorpay Checkout is closed or fails.

**Unpaid FULL order: Razorpay is asked first**, because closing Checkout does not prove nothing was paid:

| Razorpay says             | Answer                                                                    |
| ------------------------- | ------------------------------------------------------------------------- |
| nothing paid              | Cancelled, the slots are free at once (`result: "closed"`).               |
| captured                  | Not cancelled: the booking is confirmed (`result: "confirmed"`).          |
| authorized (not captured) | 409: Razorpay is about to capture it. Keep polling the order.             |
| unreachable               | 502: nothing changes. Try again; the hold ends at `holdExpiresAt` anyway. |

Then the server frees the slots right away.
For each payment, it looks at the stored status before it calls Razorpay:

| Payment status       | Action                                                                                                                                                                  |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pending` / `failed` | No Razorpay call. The share becomes `cancelled`.                                                                                                                        |
| `authorized`         | Recorded in `uncapturedPaymentIds`, then **captured and refunded at once** (`speed: "optimum"`). The share becomes `captured` and its refund is tracked like any other. |
| `captured`           | `POST /v1/payments/{id}/refund` with `speed: "optimum"`. The refund id is stored, and a repeat refund call counts as already done.                                      |

Reservations on an unpaid order are dropped.
A **confirmed** order can be cancelled only before the day of play (India date).
Its bookings are marked `cancelled`, every captured share is refunded in full, the redeemed points are returned, the booking points are removed, and the coupon use is undone (`usedCount - 1`, and the redemption document is deleted).

### Expiry

An order expires when it has not reached `confirmed` and `holdExpiresAt` has passed.
The background sweep and the lazy checks on reads mark the order and its unpaid or authorized shares `expired`, remove the slot holds, and drop the reservations.
Points and the coupon are never deducted.
Authorized shares are captured and refunded at once, and any captured share is refunded.
Slot holds also stop blocking at `holdExpiresAt` on their own (`isHoldActive`), so availability is correct before the sweep runs.

A late payment is handled as follows:

- **FULL**: a payment captured after expiry or cancellation is refunded in full, and the player is told why on WhatsApp and email (`late_payment_refund`).
- **SPLIT**: a payment authorized after the hold never counts for the booking; it is captured and refunded at once. "After" is judged by Razorpay's payment time, so a payment made in time whose webhook arrives late still counts. A payment into a cancelled or expired split is refunded the same way, and the payer is told so (`late_payment_refund`). A second payment for a share that is already paid, or a payment of the wrong amount, is refunded the same way too.

### Releasing authorized payments

Razorpay has no call that releases an authorized payment. Left alone, it refunds an uncaptured payment only after the manual capture window, "within 5 days", and the money stays blocked meanwhile (seen in DEV: still authorized hours after a cancel). So whenever a SPLIT order will not use an authorized payment, `releaseAuthorized` (`order-lifecycle.js`):

1. asks Razorpay for the payment: already `refunded` (Razorpay's own auto-refund) or `failed` means nothing to do;
2. captures it if it is still `authorized` (3 attempts);
3. refunds it with `speed: "optimum"`. The share's own payment becomes a `captured` share whose refund is tracked, retried and reported like every other (`refundId`, `refundStatus`, admin list); a late, duplicate or wrong-amount payment is refunded directly.

It runs on cancel and expiry (the cancel response already shows `refund_initiated`), after a late, duplicate or wrong-amount `payment.authorized`, and in the sweeper. Progress per payment is on the share: `releasedPaymentIds`, `releaseAttempts`, `releaseClaimedAt`, `releaseError`. A failed try is retried with the refund backoff, up to 5 tries; then the log shows `REFUND NEEDS MANUAL ACTION` (Razorpay's auto-refund remains the fallback). The `payment.captured` webhook of our own capture changes nothing.
The cost: Razorpay keeps its fee on a payment that was captured and refunded.

- **SPLIT at the deadline**: before expiring, the server asks Razorpay about every unpaid share (lost or late `payment.authorized` webhooks). If everyone paid in time, the shares are captured and the booking is confirmed instead.

### Idempotency

These checks make repeated webhook deliveries and status reads harmless:

- **Repeated deliveries.** `paymentEvents/razorpay_{x-razorpay-event-id}` skips a delivery that was already processed.
- **Repeated payment events.** Each handler compares `razorpay_payment_id` with the share's state, so a repeated event changes nothing.
- **Exactly-once settlement.** Settlement happens in the same transaction that sets `confirmed`.

### Retired: `/api/payment` checkout and `/api/split-payment`

The old app checkout (`POST /api/payment/create-order`, `verify`, `cancel`, `status/:orderId`) and `/api/split-payment` were removed: every app pays through `/api/orders`. Only `POST /api/payment/webhook` remains (the URL set in the Razorpay dashboard).
A payment that still arrives for an old checkout (`notes.kind` `booking` or `split`, `pendingOrders` / `splitGroups`) is refunded in full by the webhook. The other paid features use the payments platform: see [payments.md](payments.md).

## Razorpay setup

- **Webhook.** Set the URL to `<API>/api/payment/webhook`, and use `RAZORPAY_WEBHOOK_SECRET` as the secret.
  Subscribe to `payment.authorized`, `payment.captured`, `payment.failed`, `refund.processed` and `refund.failed`.
  For group bookings, also subscribe to `payment_link.paid`, `payment_link.cancelled` and `payment_link.expired`.
- **Manual capture.** Per-order capture settings override the Dashboard's automatic capture setting.
  `manual_expiry_period` can be at most 7200 minutes.
  The server never captures a share after the app hold ends; the buffer only covers late confirmations from the payment method.
- **`refund_speed`** in `capture_options` is `normal`, because Razorpay's documentation lists only that value.
  Cancellation refunds use `speed: "optimum"`.

## Endpoints

All of these return `{ success, data }`.
Errors return `{ success: false, error: { code, message, details? } }`.

| Method and path                                    | Auth                                       | Body or result                                                                            |
| -------------------------------------------------- | ------------------------------------------ | ----------------------------------------------------------------------------------------- |
| `POST /api/orders`                                 | Bearer                                     | See the request below. Returns 201 `{ order, checkout }`.                                 |
| `GET /api/orders`                                  | Bearer                                     | `{ orders }`: the newest 20 **paid** orders. `?includeUnpaid=true` adds unpaid checkouts. |
| `GET /api/orders/:orderId`                         | Bearer (owner or admin)                    | `{ order }`. Poll after Checkout; asks Razorpay while unpaid.                             |
| `GET /api/orders/split/:splitGroupId`              | optional                                   | `{ order, keyId }`. Phones are masked for anyone who is not a participant. Asks Razorpay. |
| `DELETE /api/orders/:orderId`                      | Bearer (owner or admin)                    | optional `{ reason }`. Returns `{ result, order }`. Unpaid FULL: asks Razorpay first.     |
| `POST /api/orders/:orderId/cancel`                 | Bearer (owner or admin)                    | Same as `DELETE`.                                                                         |
| `/api/orders/group…`, `/api/orders/admin/refunds…` | see [group-bookings.md](group-bookings.md) | Group bookings (payment links) and the admin refund list and retry                        |

Create request:

```json
{
  "cartId": "<uid, optional>",
  "paymentMode": "SPLIT",
  "userDetails": {
    "fullName": "Test User",
    "email": "test.user@example.com",
    "phone": "9000000001"
  },
  "splitCount": 2,
  "participants": [{ "name": "Test Friend", "phone": "9000000002", "email": "friend@example.com" }]
}
```

`fullName`, `email` and `phone` may also be sent at the top level.
For FULL, leave out `splitCount` and `participants`.
For SPLIT, `participants` must hold `splitCount - 1` teammates, and every phone number must be different.

The FULL `checkout` object is `{ orderId, razorpayOrderId, amount (paise), currency, keyId, prefill, holdExpiresAt }`.
Pass `razorpayOrderId` as `order_id` to Razorpay Checkout.
A repeat of the same checkout returns the same objects plus `resumed: true`.

App flow (FULL): `POST /api/orders` -> open Checkout -> on success, poll `GET /api/orders/:orderId` until `confirmed` (or `refund_initiated` / `refunded` with `cancelReason`) -> on dismiss or failure, `POST /api/orders/:orderId/cancel` (on 409, keep polling).

The SPLIT `checkout` object is `{ orderId, splitGroupId, splitLink, keyId, currency, holdExpiresAt, participants: [{ index, role, name, phone, amount, amountPaise, razorpayOrderId, paymentLinkUrl }] }`. The organizer (index 0) has `razorpayOrderId` (open Checkout with it) and `paymentLinkUrl: null`; each teammate has `razorpayOrderId: null` and their `paymentLinkUrl`.
Each person pays their own `razorpayOrderId`.
On the pay page (`GET /api/orders/split/:splitGroupId`), each share has `payable`: show the Pay button only when it is `true`. A share that is paid, or an order that is cancelled, expired or past its hold, has `payable: false` and no `razorpayOrderId`.
After paying, a teammate polls the same page until the share shows `authorized` (or the order `confirmed`).

## Testing

### Automated (Vitest, offline)

Run `npm test`.
The orders tests are in `tests/orders.test.js`, which uses in-memory repositories and a fake Razorpay client.
They cover:

- validation
- FULL success, with points and the coupon deferred until capture and duplicate webhooks ignored
- a repeat checkout resumed (also two taps at once), a changed one replacing the unpaid order, 502 when Razorpay cannot say
- another player blocked by the hold
- `GET /orders/:id` asking Razorpay when the webhook is late (throttled), the late webhook changing nothing
- cancel asking Razorpay first: nothing paid, unreachable (502), authorizing (409), captured (confirmed)
- `payment.failed` keeping the hold and the reservation, then a retry
- cancelling a confirmed FULL order, with an `optimum` refund, points returned, the coupon undone and `refund.processed`
- SPLIT with paise-exact shares, authorization share by share (the last one found by the pay page read), then capture of all and settlement
- SPLIT (organizer by Checkout, teammates by Payment Link): either one paying last books it, a link Razorpay cannot create (502), cancel cancels the links and refunds
- SPLIT scenarios: no webhook at all (found at the deadline and booked), paid in time with a late webhook, a teammate's link paid after the deadline (expired, both refunded), the organizer paid after the deadline (refunded at once), paid into a cancelled split (refunded at once, payer told), `payable` on the pay page, a share paid twice (the extra payment refunded, the booking completes), a wrong amount (refunded, paid again), already auto-refunded by Razorpay (nothing done), a release that keeps failing (stops after 5 tries), a failed payment retried, a failed capture retried by the sweeper, two taps at once, the cart while the split collects
- cancelling an authorized SPLIT order: the authorized share captured and refunded at once, our own `payment.captured` ignored
- cancelling after a partial capture: both shares refunded, a failed release retried by the sweeper after the backoff
- sweeper expiry, lazy expiry, and a late captured payment being refunded with a message

### Postman (sequence)

Import `postman/TurfBuddie-Backend.postman_collection.json` and the DEV environment.
Seed the data (`npm run db:seed:dev`), start `npm run dev`, and set these environment values:

- `idToken` (`npm run dev:token`)
- `razorpayKeySecret`
- `razorpayWebhookSecret`

The **Orders** folder runs in order (A to G) in the Collection Runner or with Newman, for example:
`npx newman run postman/TurfBuddie-Backend.postman_collection.json -e <env> --folder "A. FULL: pay full amount (auto capture)"`.
Each request's Tests save `cartId`, `orderId`, `splitGroupId` and the Razorpay ids, and they check status codes, server totals and deferred deductions.

| Step    | Request                                                            | Checks                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ------- | ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A1      | `POST /cart` with coupon `TESTFLAT100` and `redeemPoints: true`    | Saves `cartTotal`, `pointsBefore` and `cartPointsUsed`.                                                                                                                                                                                                                                                                                                                                                                                                                    |
| A2      | `POST /orders` with FULL                                           | 201, `pending_payment`, `amount == cartTotal`, `discountsSettled == false`.                                                                                                                                                                                                                                                                                                                                                                                                |
| A3      | `GET /loyalty/points`                                              | The balance has not changed.                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| A4–A5   | signed `payment.authorized`, then `payment.captured`               | 200 for each.                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| A6–A7   | `GET /orders/{{orderId}}`, `GET /loyalty/points`                   | `confirmed`. The balance is `before - used + 25 × slots`.                                                                                                                                                                                                                                                                                                                                                                                                                  |
| A8–A9   | `DELETE /orders/{{orderId}}`, then points                          | `refund_initiated`, and the points are back.                                                                                                                                                                                                                                                                                                                                                                                                                               |
| A10–A11 | signed `refund.processed`                                          | `refunded`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| B1–B7   | FULL, then `payment.failed`, then cancel                           | `failed` with a reason, the slot is still held, then `cancelled` and the slot is free.                                                                                                                                                                                                                                                                                                                                                                                     |
| C1–C8   | SPLIT between 2 (organizer by Checkout, teammate by Razorpay link) | The organizer gets a Razorpay order and no link, the teammate an `rzp.io` link and no order; the pay page offers Checkout only to the organizer and masks phones; the organizer view has the teammate's link (saved as `teammateLinkId`) and the invites; the cart shows the split (`pendingOrder`, `canCheckout: false`); 1 of 2 authorized with nothing settled; the teammate's signed `payment_link.paid`; then cancel (`refund_initiated`) and the cart is free again. |
| D1–D3   | SPLIT that nobody pays                                             | After the hold, `GET` returns `expired`. Set `BOOKING_HOLD_MINUTES=5` in DEV to wait less.                                                                                                                                                                                                                                                                                                                                                                                 |
| E1–E2   | Validation                                                         | 400 and 403.                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| G1–G7   | FULL: double tap, slot held, Checkout closed                       | The repeat returns the same order (`resumed: true`), the slot shows in `heldSlots`, the poll stays `pending_payment`, cancel answers `closed` and frees the slot.                                                                                                                                                                                                                                                                                                          |

Postman uses fake payment ids (`pay_POSTMAN…`).
FULL confirmation, payment failures, cancellations and expiry need no Razorpay call, so they work as they are.
Two steps do call Razorpay, so with fake ids they fail and the server logs the failure:

- **SPLIT capture.** C6b accepts `captureState: "partial"` (the organizer's capture).
- **Refunds.** The order stays `refund_initiated` until A10; in C7 the teammate's refund and the organizer's release are retried by the sweeper.

For a fully green SPLIT run, use Razorpay **test mode**: the teammate opens their `rzp.io` link (logged by C2, also in C3b) and the organizer pays with Checkout using a page like the one below.
Use the test card `4111 1111 1111 1111` or the UPI id `success@razorpay`, and point a tunnel (for example ngrok) at `/api/payment/webhook` so that real webhooks arrive.

```html
<script src="https://checkout.razorpay.com/v1/checkout.js"></script>
<script>
  // keyId and razorpayOrderId come from checkout.participants[0] (the organizer) in the POST /api/orders response
  new Razorpay({
    key: 'rzp_test_xxx',
    order_id: 'order_xxx',
    handler: (r) => console.log(r), // no verify call: the webhook completes it; poll GET /api/orders/:orderId
  }).open();
</script>
```

### Sample webhook payloads

Each payload is signed as `x-razorpay-signature = hex(HMAC_SHA256(RAZORPAY_WEBHOOK_SECRET, rawBody))`.
Add `x-razorpay-event-id: evt_<unique>` to each delivery, and send the same id again to test the dedupe.

```bash
BODY='{"event":"payment.authorized","payload":{"payment":{"entity":{"id":"pay_T1","order_id":"order_XXX","amount":50850,"status":"authorized","notes":{}}}}}'
SIG=$(printf '%s' "$BODY" | openssl dgst -sha256 -hmac "$RAZORPAY_WEBHOOK_SECRET" | cut -d' ' -f2)
curl -X POST http://localhost:4000/api/payment/webhook -H 'Content-Type: application/json' \
  -H "x-razorpay-signature: $SIG" -H 'x-razorpay-event-id: evt_T1' -d "$BODY"
```

```json
{
  "event": "payment.captured",
  "payload": {
    "payment": {
      "entity": {
        "id": "pay_T1",
        "order_id": "order_XXX",
        "amount": 136200,
        "status": "captured",
        "notes": {}
      }
    }
  }
}
```

```json
{
  "event": "payment.failed",
  "payload": {
    "payment": {
      "entity": {
        "id": "pay_T2",
        "order_id": "order_XXX",
        "amount": 136200,
        "status": "failed",
        "error_code": "BAD_REQUEST_ERROR",
        "error_description": "Payment was declined by the bank",
        "error_reason": "payment_failed",
        "notes": {}
      }
    }
  }
}
```

```json
{ "event": "refund.processed", "payload": { "refund": { "entity": { "id": "rfnd_T1", "payment_id": "pay_T1", "amount": 136200, "status": "processed", "speed_processed": "instant", "notes": { "kind": "order", "orderId": "<orderId>", "shareIndex": "0" } } } }
```

Real Razorpay payment events carry the checkout's `notes`, not the order's.
The server finds the order by `order_id` (`orders.razorpayOrderIds`), so empty `notes` are fine.
