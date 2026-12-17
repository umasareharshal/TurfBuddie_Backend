# Group bookings: one Razorpay Payment Link per member, all or nothing

A group booking splits a turf booking between 2 to 30 members.
Each member pays their own share through their own **Razorpay Payment Link**, which they receive by WhatsApp and email.
The booking is confirmed only when **every** member pays within `BOOKING_HOLD_MINUTES`, which is 30 minutes by default.
If even one member has not paid by then, the whole booking is cancelled, the slot is released at once, and every payment already taken is refunded automatically.

Group bookings are SPLIT orders in the `orders` collection with `splitChannel: "payment_link"`, so they reuse the Orders API state machine (see [orders-api.md](orders-api.md)).
The older SPLIT flow (`POST /api/orders` with `paymentMode: "SPLIT"`, Razorpay Checkout and manual capture) and the individual FULL payment are unchanged.

## Flow

1. **Create.** The organizer sends `POST /api/orders/group` with every member, the organizer first.
   - The server prices the booking (the same pricing as the cart) and splits the total.
     The split is equal by default; the organizer's share absorbs any rounding.
     The organizer can instead give an amount for every member; those amounts must add up to the total exactly.
   - The server creates one Payment Link per member.
     If any link cannot be created, the links already created are cancelled and the request fails with a 502.
   - In one transaction, it checks that the slots are free (an active reservation of another group counts as taken), writes the slot **holds**, and writes the group booking with status `pending_split`.
     Holds are `Turfs.timeSlots` entries with `status: "pending"` and `holdExpiresAt` set to 30 minutes.
     If the transaction fails (for example, the slot is taken), the links are cancelled.
   - Nothing is booked yet, and the organizer has no order yet: `GET /api/orders` does not list group bookings until they are confirmed.
2. **Notify.** Every member gets a WhatsApp message and an email with their own link, their share, the total and the deadline.
3. **Pay.** A member opens their link and pays. Razorpay captures payments made on a link automatically.
   - Razorpay sends `payment_link.paid`. The server verifies the webhook signature and finds the group from the link's notes (or its link id).
   - It checks that the link belongs to that member and that the amount is exactly their share.
     A payment of any other amount is refunded and does not count.
   - It marks the member's share `captured` (**SUCCESS**) and recalculates the paid and pending amounts.
   - A `payment.captured` event for the same payment is recognised as already processed.
4. **Everyone paid in time.** In one transaction the holds become confirmed bookings, so the slots are **BOOKED**, and the group becomes `confirmed`: this is the one order.
   Every member is sent a confirmation.
5. **The deadline passes and someone has not paid.** The sweeper closes the group (status `expired`, then `refund_initiated` when there are payments to refund).
   - Holds are removed **immediately**, so the slot is AVAILABLE. This does not wait for the refunds.
   - The links of members who have not paid are cancelled.
   - Each captured payment is refunded through the Refund API, for the exact amount, with `speed: "optimum"`.
   - Members who paid get a WhatsApp message and an email with the refund ID.
     Members who did not pay get a "booking cancelled" message instead, with no refund wording.
6. **Refund tracking.** Each refund goes from `INITIATED` to `PROCESSED` when the `refund.processed` webhook arrives, or when the sweeper finds it processed with Razorpay.
   - A refund request that fails is retried with a backoff.
   - A refund Razorpay reports as failed (`refund.failed`) is requested again.
   - When the automatic retries are used up, the refund is listed for an admin.

### The deadline is enforced by the server, never by the app

- **The sweeper.** The background sweeper (`ORDER_SWEEP_INTERVAL_SECONDS`, 60 by default) expires due groups.
  Before expiring one, it asks Razorpay whether the unpaid members' links were paid (in case a webhook was lost).
  If everyone paid before the deadline, the group is confirmed instead.
- **Lazy checks.** Reading a group, the organizer's orders, or a turf's booked slots also expires what is due.
- **Hold expiry.** Holds stop blocking on their own at `holdExpiresAt`, so availability is right even before the sweeper runs.
- **Link expiry.** Each link expires at the deadline (`expire_by`), so Razorpay itself stops accepting payments.
  Razorpay requires `expire_by` to be at least 15 minutes ahead, so the server leaves it out when `BOOKING_HOLD_MINUTES` is shorter.
- **Restarts.** Everything is stored in the database (`open: true` marks unfinished work), so a restart loses nothing.

### Late payments

A payment made after the deadline, judged by Razorpay's payment time:

- **Group not closed yet.** The group expires immediately and every captured payment is refunded, including the late one.
  A group can never be confirmed with a late payment, even when it was the last one.
- **Group already closed.** The payment is refunded and the member is notified ("your payment was received after the 30-minute payment deadline").
  The group is never reactivated, and the slot (which may already be booked by another group) is not touched.

## Statuses

| Shown as (`bookingStatus`) | `orders.status`                                                    | Slot (`slotStatus`) | Order (`orderStatus`) |
| -------------------------- | ------------------------------------------------------------------ | ------------------- | --------------------- |
| `PENDING_PAYMENT`          | `pending_split`                                                    | `RESERVED`          | `NOT_CREATED`         |
| `CONFIRMED`                | `confirmed`                                                        | `BOOKED`            | `CREATED`             |
| `EXPIRED`                  | `expired`, or `refund_initiated` / `refunded` with `expiredAt` set | `AVAILABLE`         | `NOT_CREATED`         |
| `CANCELLED`                | `cancelled`, or `refund_initiated` / `refunded`                    | `AVAILABLE`         | `NOT_CREATED`         |

A confirmed group that is cancelled later (`DELETE /api/orders/:orderId`, before the day of play) shows `orderStatus: "CANCELLED"`.

- **Member payment** (`paymentStatus`): `SUCCESS` (captured), `PENDING` (not paid), or `FAILED` (the last attempt failed; the member can try again on the same link).
- **Member refund** (`refundStatus`):

| Value          | Meaning                                                                                                                                                 |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `NOT_REQUIRED` | Nothing was captured, or the booking stands.                                                                                                            |
| `PENDING`      | The booking is closed, and the refund is about to be sent or is being sent.                                                                             |
| `INITIATED`    | Razorpay accepted the refund request. This is **not** completion.                                                                                       |
| `PROCESSED`    | Razorpay confirmed the refund, through the `refund.processed` webhook or a status check with Razorpay. Never set just because the request was accepted. |
| `FAILED`       | The last request failed, or Razorpay reported the refund failed. It is retried automatically; `needsAttention: true` once retries are used up.          |

## Refund safety

- **One refund per payment.** Before a refund is sent, the share is **claimed** in a transaction (stored `refundStatus: "pending"`, `refundClaimedAt`).
  So two runs (the timeout, a webhook, a second server) never both refund the same payment.
  A run that crashed releases its claim after 2 minutes.
- **Razorpay is asked first.** Before refunding, the server lists the payment's refunds at Razorpay.
  A refund that already exists (a run that crashed after Razorpay accepted it) is adopted rather than requested again.
- **Exact amount.** The captured amount is refunded. Only captured payments are refunded; nothing else is.
- **Stored per member.** Each share records `refundId`, `razorpayPaymentId`, `refundAmountPaise`, `refundInitiatedAt`, `refundStatus`, `refundAttempts`, `refundError`, `failedRefundIds`, `refundCheckedAt` and `refundedAt`.
- **Retries.** A failed request is retried after 0 s, 1 min, 5 min, 15 min and 60 min, five attempts in all (`lifecycleSettings` in `order-lifecycle.js`).
  After that it is logged as `REFUND NEEDS MANUAL ACTION` and listed by `GET /api/orders/admin/refunds`.
- **Reconciliation.** Initiated refunds whose webhook has not arrived are checked with Razorpay every `REFUND_STATUS_CHECK_MINUTES` (30 by default) until they are processed or failed.

## API

All responses are `{ success, data }`. Errors are `{ success: false, error: { code, message, details? } }`.

| Requirement                     | Method and path                                  | Auth                               |
| ------------------------------- | ------------------------------------------------ | ---------------------------------- |
| Create group booking + links    | `POST /api/orders/group`                         | Bearer (the organizer)             |
| Group payment status            | `GET /api/orders/group/:groupBookingId/status`   | none (no contact details returned) |
| Group booking details           | `GET /api/orders/group/:groupBookingId`          | Bearer (organizer or admin)        |
| Cancel group booking            | `POST /api/orders/group/:groupBookingId/cancel`  | Bearer (organizer or admin)        |
| Refund status per member        | `GET /api/orders/group/:groupBookingId/refunds`  | Bearer (organizer or admin)        |
| Refunds needing action (admin)  | `GET /api/orders/admin/refunds[?attention=true]` | Bearer (admin claim)               |
| Process / retry refunds (admin) | `POST /api/orders/admin/refunds/:orderId/retry`  | Bearer (admin claim)               |
| Razorpay webhook                | `POST /api/payment/webhook` (existing)           | Razorpay signature                 |

- **Generating links.** Links are generated inside `POST /api/orders/group`, all or none. They are returned in `groupBooking.members[].paymentLink` and in `GET /api/orders/group/:id`.
- **`:groupBookingId`.** This is the `GRP…` id; the order id also works.
- **Rate limit.** The status endpoint is rate-limited with the rest of `/api/orders` (30 requests per minute per IP).
  It checks unpaid links with Razorpay at most every 30 seconds per group.

### Create

`POST /api/orders/group`

```json
{
  "turfId": "<turf id>",
  "timeSlots": ["2 PM - 3 PM"],
  "date": "2027-03-14",
  "sport": "Football",
  "format": "7v7",
  "couponCode": null,
  "members": [
    { "name": "Rahul", "phone": "9876543210", "email": "member1@gmail.com" },
    { "name": "Amit", "phone": "9876543211", "email": "member2@gmail.com" },
    { "name": "Sagar", "phone": "9876543212", "email": "member3@gmail.com" },
    { "name": "Rohit", "phone": "9876543213", "email": "member4@gmail.com" }
  ]
}
```

- **Slot.** `date` can be replaced by `daySlot` + `monthSlot` ("Sunday", "14 Mar").
  Leave out `turfId` (and `timeSlots`, the date, sport and format) to book the caller's cart instead.
- **Members.** `members[0]` is the organizer (the logged-in user). Every member needs a name, a valid Indian mobile number and an email.
  Phones and emails must be unique; emails are compared case-insensitively.
- **Custom amounts.** Give every member an `amount` in rupees, for example `[350, 150, 150, 150]`; they must add up to the total.
  Give no amounts for an equal split.

| Status | When                                                                                                           |
| ------ | -------------------------------------------------------------------------------------------------------------- |
| 400    | Invalid member, duplicate phone or email, amounts that do not add up, missing date or slots                    |
| 404    | Turf not found, or an empty cart                                                                               |
| 409    | `Already booked: …` (`details.unavailableSlots`), or the organizer already has a group waiting for these slots |
| 502    | Razorpay could not create the links                                                                            |

Response `201`:

```json
{
  "success": true,
  "data": {
    "order": {
      "orderId": "AbC123…",
      "status": "pending_split",
      "paymentMode": "SPLIT",
      "split": { "splitGroupId": "GRP3F9A0C1B2D", "channel": "payment_link" }
    },
    "groupBooking": {
      "groupBookingId": "GRP3F9A0C1B2D",
      "orderId": "AbC123…",
      "totalAmount": 800,
      "paidAmount": 0,
      "pendingAmount": 800,
      "bookingStatus": "PENDING_PAYMENT",
      "orderStatus": "NOT_CREATED",
      "slotStatus": "RESERVED",
      "expiresAt": "2026-12-06T15:00:00.000Z",
      "turfName": "Green Arena",
      "sport": "Football",
      "format": "7v7",
      "timeSlots": ["2 PM - 3 PM"],
      "members": [
        {
          "memberId": 1,
          "name": "Rahul",
          "amount": 200,
          "paymentStatus": "PENDING",
          "refundStatus": "NOT_REQUIRED",
          "role": "organizer",
          "phone": "9876543210",
          "email": "member1@gmail.com",
          "paymentLink": { "id": "plink_Abc", "url": "https://rzp.io/i/Abc", "status": "created" },
          "payment": null,
          "refund": {
            "refundStatus": "NOT_REQUIRED",
            "refundId": null,
            "refundAmount": null,
            "attempts": 0,
            "needsAttention": false
          }
        }
      ]
    }
  }
}
```

### Status

`GET /api/orders/group/GRP3F9A0C1B2D/status`

```json
{
  "groupBookingId": "GRP3F9A0C1B2D",
  "orderId": "AbC123…",
  "totalAmount": 800,
  "paidAmount": 600,
  "pendingAmount": 200,
  "members": [
    {
      "memberId": 1,
      "name": "Rahul",
      "amount": 200,
      "paymentStatus": "SUCCESS",
      "refundStatus": "NOT_REQUIRED"
    },
    {
      "memberId": 2,
      "name": "Amit",
      "amount": 200,
      "paymentStatus": "SUCCESS",
      "refundStatus": "NOT_REQUIRED"
    },
    {
      "memberId": 3,
      "name": "Sagar",
      "amount": 200,
      "paymentStatus": "SUCCESS",
      "refundStatus": "NOT_REQUIRED"
    },
    {
      "memberId": 4,
      "name": "Rohit",
      "amount": 200,
      "paymentStatus": "PENDING",
      "refundStatus": "NOT_REQUIRED"
    }
  ],
  "bookingStatus": "PENDING_PAYMENT",
  "orderStatus": "NOT_CREATED",
  "slotStatus": "RESERVED",
  "refundInitiatedAmount": 0,
  "expiresAt": "2026-12-06T15:00:00.000Z",
  "confirmedAt": null,
  "cancelledAt": null,
  "cancelReason": null
}
```

### Refunds

`GET /api/orders/group/GRP3F9A0C1B2D/refunds`, after the deadline passed with Rohit unpaid:

```json
{
  "groupBookingId": "GRP3F9A0C1B2D",
  "bookingStatus": "EXPIRED",
  "totalRefund": 600,
  "initiatedAmount": 600,
  "processedAmount": 0,
  "members": [
    {
      "memberId": 1,
      "name": "Rahul",
      "amount": 200,
      "paymentStatus": "SUCCESS",
      "refundStatus": "INITIATED",
      "refundId": "rfnd_Xyz",
      "paymentId": "pay_Abc",
      "refundAmount": 200,
      "initiatedAt": "2026-12-06T15:00:41.000Z",
      "processedAt": null,
      "attempts": 1,
      "error": null,
      "needsAttention": false
    },
    {
      "memberId": 4,
      "name": "Rohit",
      "amount": 200,
      "paymentStatus": "PENDING",
      "refundStatus": "NOT_REQUIRED",
      "refundId": null,
      "refundAmount": null
    }
  ]
}
```

### Cancel

`POST /api/orders/group/:groupBookingId/cancel` with `{ "reason": "match called off" }` returns `{ result: "closed", groupBooking }`.
Paid members are refunded and the slot is released.
A confirmed group can be cancelled only before the day of play, as with `DELETE /api/orders/:orderId`.

### Admin

- **`GET /api/orders/admin/refunds?attention=true`** returns `{ refunds: [{ orderId, groupBookingId, memberId, name, paymentId, refundAmount, refundStatus, refundId, attempts, error, needsAttention, … }], needsAttention }`.
  Without `attention=true` it lists every refund that is not complete yet.
- **`POST /api/orders/admin/refunds/:orderId/retry`** resets the attempts of the refunds that gave up and requests them again.
  It can never refund a payment twice, and it checks initiated refunds with Razorpay now.
  It returns `{ refunded, checked, changed, status, refunds }`.

### Webhook

`POST /api/payment/webhook` handles these events, all signature-checked and deduplicated by `x-razorpay-event-id`:

- `payment_link.paid`: records the member's payment.
- `payment.captured` / `payment.failed`: link payments are matched by their notes.
- `refund.processed` / `refund.failed`.
- `payment_link.cancelled` / `payment_link.expired`: logged only.

## Logs

These are logged everywhere, with ids, amounts and statuses only:

- creation and slot reservation;
- `Group payment link generated` (one per member);
- `Group member payment successful`, `Group payment progress` (paid members and amounts), `Payment link webhook processed`;
- `Group booking confirmed`, or `Order closed`, `Slot released`, `Group payment link cancelled`, `Refund initiated` / `Refund request failed` (with `refundId`, `paymentId`, `amountPaise`), `Refund processed`, and `Group booking cancelled` (every refund with its status);
- `Order notifications` (sent, skipped and failed per member and channel, for example `2:email:skipped(SMTP not configured)`).

**Development only** (`NODE_ENV=development`): readable blocks with names, phones, emails and payment URLs.
These are `GROUP SPLIT PAYMENT` per member, `GROUP BOOKING CONFIRMED` and `GROUP BOOKING CANCELLED` (with the `AUTOMATIC REFUNDS` section).
Personal details and payment URLs are never logged in other environments.
API keys, secrets, signatures and card data are never logged.

## Configuration

| Variable                                                                               | Default                                                   | Purpose                                                                                                       |
| -------------------------------------------------------------------------------------- | --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET`                    | none                                                      | Razorpay API and webhook signature (Test Mode keys in DEV)                                                    |
| `BOOKING_HOLD_MINUTES`                                                                 | `30`                                                      | Payment deadline and slot reservation                                                                         |
| `ORDER_SWEEP_INTERVAL_SECONDS`                                                         | `60`                                                      | Background sweeper (expiry, refund retries and checks). Keep it on.                                           |
| `REFUND_STATUS_CHECK_MINUTES`                                                          | `30`                                                      | How often an initiated refund is checked with Razorpay when no webhook came                                   |
| `RAZORPAY_PAYMENT_LINK_NOTIFY`                                                         | `false`                                                   | Also let Razorpay send its own SMS / email with each link                                                     |
| `WEB_APP_URL`                                                                          | none                                                      | When set, the link redirects to `<WEB_APP_URL>/split-pay/<groupBookingId>` after payment                      |
| `NOTIFY_GROUP_PAYMENT_LINK`, `NOTIFY_GROUP_REFUND`                                     | `true`                                                    | Event switches                                                                                                |
| `SPLIT_PAYMENT_DELIVERY`                                                               | `send`                                                    | `log`: no WhatsApp or email; each member's details and payment URL are logged (`Group payment link NOT SENT`) |
| `HELLOTICK_GROUP_PAYMENT_TEMPLATE`, `HELLOTICK_GROUP_REFUND_TEMPLATE`                  | none (plain text)                                         | Approved WhatsApp templates (variables in [notifications.md](notifications.md))                               |
| `EMAIL_GROUP_PAYMENT_SUBJECT`                                                          | `Complete Your Turf Booking Payment`                      | Email subject                                                                                                 |
| `EMAIL_GROUP_REFUND_SUBJECT`                                                           | `Turf Booking Cancelled - Your Refund Has Been Initiated` | Email subject                                                                                                 |
| `ENABLE_WHATSAPP_NOTIFICATIONS`, `ENABLE_EMAIL_NOTIFICATIONS`, `HELLOTICK_*`, `SMTP_*` | as before                                                 | Channels. A channel that is off or not configured is recorded as `skipped`, never `sent`.                     |

## Testing

### Automated

`tests/group-booking.test.js` runs offline, with a fake Razorpay and fake WhatsApp / email providers behind the real dispatcher.
Run it with `npm test`.

| Scenario                                    | Test                                                                                                                                                                          |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 4 members, ₹800                             | ₹200 each, sum = total, custom amounts validated                                                                                                                              |
| Generate payment links                      | 4 unique links, references, notes and `expire_by`                                                                                                                             |
| All 4 pay within 30 min                     | One order, slots BOOKED, confirmation to all members                                                                                                                          |
| 1 member pays / 3 members pay               | Still `PENDING_PAYMENT`, paid and pending amounts                                                                                                                             |
| 3 pay, 1 does not                           | Expired, slot AVAILABLE, no order, ₹600 refunded (3 refunds, exact amounts), unpaid link cancelled                                                                            |
| Refund initiated                            | WhatsApp + email to the 3 payers only (exact texts), refund IDs                                                                                                               |
| Refund succeeds                             | `refund.processed` → PROCESSED → order `refunded`; also found through a Razorpay status check                                                                                 |
| Refund fails                                | FAILED, logged, retried until it succeeds; after 5 attempts admin list + admin retry; `refund.failed` → new refund                                                            |
| Nobody pays                                 | Expired, slot released, links cancelled, no refunds                                                                                                                           |
| Late payment after expiry                   | Refunded, member told, never reactivated, the next group's booking untouched                                                                                                  |
| Paid after the deadline, before the sweeper | Group expires, every payment refunded, never confirmed                                                                                                                        |
| Duplicate timeout execution                 | One refund per payment, one message                                                                                                                                           |
| Duplicate Razorpay webhook                  | No duplicate payment, order or refund                                                                                                                                         |
| Server restart                              | Due expiry processed from the database; a refund Razorpay already has is adopted, not repeated                                                                                |
| Another group books released slot           | Succeeds and confirms                                                                                                                                                         |
| Individual payment workflow                 | `POST /api/orders` (FULL) + `payment.captured` still confirms (`tests/orders.test.js`)                                                                                        |
| Also covered                                | Invalid signature, wrong amount, link creation failure, one reservation per slot, organizer cancel, dev-only personal-data logs, providers not configured recorded as skipped |

### Razorpay Test Mode

1. **Keys.** Put the Test Mode keys (`rzp_test_…`) in `.env.development`.
   Set `NODE_ENV=development` to see the development blocks, and use `WHATSAPP_DELIVERY=log` / `EMAIL_DELIVERY=log` to print messages instead of sending them.
2. **Tunnel.** Expose the API, for example `ngrok http 5000`.
3. **Webhook.** In the Razorpay Dashboard (Test Mode), go to Settings, then Webhooks, and add `<tunnel>/api/payment/webhook` with `RAZORPAY_WEBHOOK_SECRET`.
   Select these events:
   - `payment_link.paid`, `payment_link.cancelled`, `payment_link.expired`;
   - `payment.captured`, `payment.authorized`, `payment.failed`;
   - `refund.processed`, `refund.failed`.
4. **Create.** Call `POST /api/orders/group` (Postman: Orders, Group booking).
   The response and the development log show each member's `https://rzp.io/…` link.
5. **Everyone pays.** Open each link and pay with a test method (UPI `success@razorpay`, or a test card from Razorpay's docs).
   `GET /api/orders/group/:id/status` moves to `CONFIRMED` after the last payment.
6. **All or nothing.** Create another group, pay 3 of the 4 links, and wait 30 minutes.
   To test faster, set `BOOKING_HOLD_MINUTES=5` (links then have no `expire_by`, because Razorpay needs at least 15 minutes).
   The group becomes `EXPIRED` and the slot is free (`GET /api/turfs/:id/bookings`).
   Three refunds appear in the Dashboard under Refunds, and `GET /api/orders/group/:id/refunds` shows `INITIATED`.
   Test Mode refunds are usually processed within minutes, which sends `refund.processed` and makes them `PROCESSED`.
7. **Late payment.** Open the 4th link after expiry: Razorpay shows it cancelled.
   To test the late-payment path, replay a `payment_link.paid` webhook for that link from the Dashboard.

## Remaining external requirements

- **Razorpay account.** Payment Links must be enabled on the account (they are by default).
  Subscribe the webhook to the events above (`payment_link.paid` is new) in both Test and Live mode.
- **WhatsApp.** Plain text only reaches people who messaged the business number in the last 24 hours, so production needs approved HelloTick utility templates for `HELLOTICK_GROUP_PAYMENT_TEMPLATE` and `HELLOTICK_GROUP_REFUND_TEMPLATE` (variable order in [notifications.md](notifications.md)).
- **Email.** Production needs SMTP credentials (`SMTP_*`).
- **Frontend.** The apps need the Split Payment form (name, phone and email per member, optional amounts) and the group status screen.
  Use `GET /api/orders/group/:id/status`; the server owns the deadline.
  This repository is the backend only.
