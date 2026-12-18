# Turf slot bookings (Partner App)

Turf owners publish **slots** in the Partner App. Customers book a slot on a date: free slots are confirmed at once, paid slots after Razorpay's payment.
This sits beside the older cart / Orders API bookings and shares their slot list, so the two never double-book.

Code: `src/modules/turf-bookings/`. Tests: `tests/turf-bookings.test.js`. Postman: `postman/TurfBuddie-Partner.postman_collection.json`.

## Data

| Where                                 | What                                                                                                                                                                    |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Turfs/{turfId}.bookingSlots[]`       | The owner's slots: `id, active, court, sports[], formats[], days[], start, durationMinutes, capacity, price, validFrom, validUntil, note, cancelledDates[]`             |
| `turfBookings/{bookingId}`            | One booking of one slot on one date. Copies court, start, length and price from the slot, so slot edits never change it                                                 |
| `turfBookingLocks/{turfId}`           | The turf lock: every slot change and slot booking reads it first and writes it last, in one Firestore transaction                                                       |
| `payments/{bookingId}`                | The payment of a paid booking (payments platform, purpose `turf_booking`, same id as the booking)                                                                       |
| `Turfs/{turfId}.timeSlots[]` (mirror) | Each active slot booking also writes one entry per hour it touches (`source: "turf_booking"`, `turfBookingId`), so the cart, WhatsApp bot and v1 API see the hour taken |

**Places.** A slot date takes up to `capacity` bookings: confirmed ones, unpaid ones until `holdExpiresAt`, and older bookings in `Turfs.timeSlots` that overlap it (cart, WhatsApp, owner blocks).
Two active slots of the same court may not overlap.
Peak and off-peak prices are separate slots (e.g. 06:00-17:00 at ₹800, 18:00-23:00 at ₹1,400).

**Price.** Server side only: `amount = price + platform fee (PLATFORM_FEE_RATE x price)`. The owner's share is `price - commission (OWNER_COMMISSION_RATE x price)`. Free slots cost nothing.

## Booking lifecycle

```
awaiting_payment --Razorpay captured--> confirmed --slot started, owner marks--> completed | no_show
     |                                     |   (unmarked: completed TURF_BOOKING_AUTO_COMPLETE_HOURS after the end)
     |                                     |--customer cancels before the cut-off--> cancelled (refund %)
     |                                     \--owner cancels it or its date--> cancelled (refunded in full)
     |--hold ran out--> expired
     |--Checkout closed, nothing paid--> cancelled
     \--paid, but it can no longer happen--> cancelled, refunded in full automatically
free slot: confirmed at once
```

`reschedule_proposed` is reserved for the owner proposing another time; nothing sets it yet.

**What each app shows** comes from one table (`turf-booking-states.js`), served by `GET /api/turf-bookings/states`. Every booking view carries its `state: { status, payment, refund }` badges (`label`, `tone`, `hint`).

| Booking status      | Customer App      | Partner App                               |
| ------------------- | ----------------- | ----------------------------------------- |
| awaiting_payment    | Awaiting payment  | not shown                                 |
| confirmed           | Booked            | Confirmed                                 |
| reschedule_proposed | New time proposed | Waiting for customer                      |
| completed           | Played            | Completed                                 |
| no_show             | Missed            | No-show                                   |
| cancelled           | Cancelled         | Cancelled (only if it had been confirmed) |
| expired             | Not completed     | not shown                                 |

| Refund status | Meaning                                                                    |
| ------------- | -------------------------------------------------------------------------- |
| none          | Nothing refunded                                                           |
| pending       | Requested; the refund engine sends it and retries until Razorpay accepts   |
| refunded      | Razorpay accepted it (instant for UPI where supported, else 5-7 days)      |
| due           | Owed but there is no payment record to refund automatically: admin settles |
| failed        | The automatic refund failed: admin retries                                 |

Payment status (`GET /api/payments/:paymentId`): `created`, `fulfilled`, `rejected` (paid, refunded because the booking could not happen), `expired`, `failed`, `partially_refunded`, `refunded`.

## Endpoints

Partner endpoints need a Firebase token with `role: owner` (or an `owners/{uid}` document) for a turf whose `ownerId` is that user; admins can use every turf. Another owner's turf answers 404.

| Endpoint                                                                    | Who      | When                                                                                  |
| --------------------------------------------------------------------------- | -------- | ------------------------------------------------------------------------------------- |
| `GET /api/partners/me/turfs`                                                | owner    | Partner App start: turf switcher                                                      |
| `GET /api/partners/me/turfs/:turfId/slots`                                  | owner    | Slots screen                                                                          |
| `POST /api/partners/me/turfs/:turfId/slots`                                 | owner    | Add a slot (409: overlaps a slot of the same court)                                   |
| `PATCH /api/partners/me/turfs/:turfId/slots/:slotId`                        | owner    | Edit or retire (`active: false`); 409 if capacity would drop below bookings on a date |
| `POST /api/partners/me/turfs/:turfId/slots/:slotId/cancel-date`             | owner    | `{ date, reason }`: close a date; its bookings are cancelled and paid ones refunded   |
| `DELETE /api/partners/me/turfs/:turfId/slots/:slotId/cancel-date/:date`     | owner    | Reopen a date                                                                         |
| `GET /api/partners/me/turfs/:turfId/bookings?date=` or `?from=&to=&status=` | owner    | Day sheet and dashboard counts; never unpaid or expired holds                         |
| `POST /api/partners/me/bookings/:bookingId/outcome`                         | owner    | `{ outcome: completed \| no_show }`, after the start                                  |
| `POST /api/partners/me/bookings/:bookingId/cancel`                          | owner    | `{ reason }`: cancel one confirmed booking, refunded in full                          |
| `GET /api/turfs/:turfId/availability?date=&sport=`                          | public   | Slot picker: price, amount, `status` available / full / blocked / past, `spotsLeft`   |
| `POST /api/turfs/:turfId/bookings`                                          | customer | `{ slotId, date, sport?, format?, idempotencyKey? }` or `Idempotency-Key` header      |
| `GET /api/payments/:paymentId`                                              | customer | Poll after Checkout until final (asks Razorpay at most every 10 s while pending)      |
| `POST /api/turf-bookings/:bookingId/cancel`                                 | customer | Checkout closed (Razorpay asked first), or a confirmed booking before the cut-off     |
| `GET /api/turf-bookings/mine`, `GET /api/turf-bookings/:bookingId`          | customer | My bookings                                                                           |
| `GET /api/turf-bookings/states`                                             | public   | The badge table                                                                       |
| `POST /api/payments/webhooks/razorpay`                                      | Razorpay | Signed webhook                                                                        |

### The customer flow in the app

1. `GET /api/turfs/:turfId/availability?date=` and show the slots.
2. `POST /api/turfs/:turfId/bookings` with a fresh `Idempotency-Key` per tap of Book.
   - `payment: null`: a free slot, already confirmed. Show "Booked".
   - Otherwise open Razorpay Checkout with `payment.checkout` (`keyId`, `orderId`, `amount` in paise).
3. Checkout `handler` (success): poll `GET /api/payments/:paymentId` every 2-3 s until `payment.status` is final. Never mark it booked yourself.
4. Checkout `ondismiss` or `payment.failed`: `POST /api/turf-bookings/:bookingId/cancel`, then show the returned booking (it may say `confirmed`: the money went through). On 409 keep polling.

### Booking rules

- The same `Idempotency-Key`, or the customer's own unpaid hold on the same slot date, returns the same booking and Razorpay order (200). A key reused for another slot or date: 409.
- A customer with a confirmed booking on a slot date can't book it again (409).
- The last place goes to one booking only: the second gets 409 "This slot is full".
- The hold never runs past the slot's start. A payment after the start, after a cancelled date, or for a place someone else took after the hold ran out is refunded in full, with the reason sent on WhatsApp.

## Razorpay

- Webhook URL: `https://<api>/api/payments/webhooks/razorpay`, secret `RAZORPAY_WEBHOOK_SECRET`.
  Events: `payment.authorized`, `payment.captured`, `payment.failed`, `refund.processed`, `refund.failed`.
- Orders use automatic capture. Refunds ask for `speed: optimum` (instant where Razorpay supports it); a refund is `refunded` only once Razorpay accepted it, and `refund.processed` / status checks keep it up to date.

## Jobs

| Script                  | Every     | Does                                                                                           |
| ----------------------- | --------- | ---------------------------------------------------------------------------------------------- |
| `npm run turf:jobs`     | 5 minutes | Expires unpaid holds that ran out (removes their mirror); completes bookings nobody marked     |
| `npm run payments:jobs` | 5 minutes | Asks Razorpay about unpaid payments (missed webhooks), expires them, sends and retries refunds |

Without the jobs nothing is double-booked (holds stop counting at `holdExpiresAt`), but expired holds keep their status until read, and a refund that failed is not retried.

## Settings

| Variable                              | Default | Meaning                                                                                                                                                 |
| ------------------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `BOOKING_HOLD_MINUTES`                | 30      | How long a paid slot is held while paying                                                                                                               |
| `TURF_BOOKING_WINDOW_DAYS`            | 30      | How many days ahead customers can book                                                                                                                  |
| `TURF_BOOKING_CANCEL_CUTOFF_HOURS`    | 6       | Customers can cancel until this many hours before the start                                                                                             |
| `TURF_BOOKING_CANCEL_REFUND_PERCENT`  | 100     | % of the amount paid refunded when the customer cancels                                                                                                 |
| `TURF_BOOKING_AUTO_COMPLETE_HOURS`    | 12      | Unmarked bookings completed this long after the end (0 = never)                                                                                         |
| `TURF_BOOKING_ALERT_WHATSAPP_NUMBERS` | empty   | TurfBuddie team numbers told about every confirmed booking                                                                                              |
| `HELLOTICK_TURF_BOOKING_TEMPLATES`    | empty   | `event:templateName,...` for `turf_booking_confirmed_customer`, `turf_booking_confirmed_owner`, `turf_booking_confirmed_team`, `turf_booking_cancelled` |

Without approved templates, WhatsApp messages are sent as plain text, which only reaches people who messaged TurfBuddie in the last 24 hours. The owner's number is `owners/{ownerId}.mobile` (or `phone`).

## Testing in Razorpay Test Mode

1. Create a slot for a turf you own, then book it for tomorrow.
2. **Success:** pay with UPI ID `success@razorpay` (or Netbanking, then Success). The status poll shows `fulfilled`; the owner's day sheet shows the booking.
3. **Back / cancel:** close Checkout and call cancel. The booking is `cancelled`, the place is free, the owner sees nothing.
4. **Failed:** pay with `failure@razorpay`. The booking stays `awaiting_payment` until the hold ends; retrying on the same order still works.
5. **Refund:** start paying, cancel the slot date as the owner, then finish paying. The payment is refunded in full and the booking shows "Refunded".

Real Google Pay / PhonePe can't pay Test Mode orders. Locally Razorpay can't reach `localhost`: the status poll confirms payments without the webhook.
