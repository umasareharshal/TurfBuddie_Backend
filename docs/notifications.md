# Order notifications (WhatsApp and email)

The Orders API (`/api/orders`, see [orders-api.md](orders-api.md)) notifies players by WhatsApp (through HelloTick) and by email.
Each channel and each event can be switched on or off in `.env`.
A notification never blocks or rolls back an order or a payment confirmation.
Every event below is also pushed to the person's phone when they have the app: see [push-notifications.md](push-notifications.md) (push is a third channel, recorded in `notificationDeliveries` like the other two).

## Events

| Event (`notificationDeliveries.event`) | When                                                                          | Who receives it                                                                                                      | Switch                          |
| -------------------------------------- | ----------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- | ------------------------------- |
| `split_invite`                         | Right after a SPLIT order and its Razorpay orders / payment links are created | Each teammate                                                                                                        | `NOTIFY_SPLIT_INVITE`           |
| `split_organizer`                      | At the same moment                                                            | The organizer                                                                                                        | `NOTIFY_SPLIT_INVITE_ORGANIZER` |
| `booking_confirmed`                    | A FULL order is captured, or every SPLIT share is captured                    | FULL: the player. SPLIT: everyone.                                                                                   | `NOTIFY_BOOKING_CONFIRMED`      |
| `order_closed`                         | Cancelled or expired                                                          | The organizer, and teammates whose money was not captured (captured shares get the automatic refund message instead) | `NOTIFY_ORDER_CLOSED`           |
| `group_payment_link`                   | A group booking is created ([group-bookings.md](group-bookings.md))           | Every member (organizer included): their own Razorpay Payment Link, share, total and deadline                        | `NOTIFY_GROUP_PAYMENT_LINK`     |
| `group_refund_initiated`               | A group member's refund is accepted by Razorpay (refund ID known)             | Only members whose payment was captured. In a group booking, members who paid get this instead of `order_closed`.    | `NOTIFY_GROUP_REFUND`           |

A FULL order that the player cancels themselves is not notified, because the player already sees the result in the app.
The turf owner's "new booking" WhatsApp message still comes from `booking-notifications.js`.

### What a teammate's invite says

- **Who and where:** the organizer's name, the turf, the sport and format, the date and the time slots.
- **The split:** the total and `splitCount`, plus how the total was divided.
  For example: "₹1,016.50 split equally between 3: ₹338.50 each, the organizer pays ₹339.50 (the extra ₹1 of rounding)".
- **Their share:** the teammate's exact amount, for example **₹338.50**.
- **The link:** their own Razorpay Payment Link (`https://rzp.io/...`, exactly their share, expiring with the hold). It is the only link in the message: no web pay page.
- **The deadline:** the slot is held for `BOOKING_HOLD_MINUTES` minutes, and the message gives the end time in India time.
  The booking is confirmed only when everyone has paid. If someone doesn't pay in time, everyone who paid gets a full refund.

The organizer's summary has no link: the organizer pays their share in the app (Razorpay Checkout).

## Code

| File                                                              | Role                                                                                                                 |
| ----------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `src/modules/notifications/order-notifications.js`                | Dispatcher. `splitCreated`, `confirmed` and `closed` never throw, and each channel runs inside `Promise.allSettled`. |
| `src/modules/notifications/order-messages.js`                     | Message content: template variables, plain text, and the email subject, HTML and text.                               |
| `src/modules/notifications/providers/whatsapp.provider.js`        | HelloTick adapter. Uses a template when one is configured, otherwise plain text.                                     |
| `src/modules/notifications/providers/email.provider.js`           | SMTP adapter (`infrastructure/mailer.js`).                                                                           |
| `src/modules/notifications/notification-deliveries.repository.js` | Delivery tracking and idempotency.                                                                                   |

The dispatcher is called from these places, and none of them waits for it to finish:

- `orders.service.js` `create`, for SPLIT orders
- `order-lifecycle.js` `afterConfirmed`, which also handles confirmations that arrive through the Razorpay webhook
- `order-lifecycle.js` `close`, after a cancel or an expiry

`GET /api/orders/:id` returns `order.notifications`, the delivery status of every message.

## Delivery tracking and idempotency

Before anything is sent, the dispatcher claims the delivery `notificationDeliveries/{orderId}_{event}_{recipientIndex}_{channel}` in a transaction.

| Status    | Meaning                                                                                                               | Sent again?                                                            |
| --------- | --------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `sent`    | Accepted by HelloTick or SMTP. `messageId` is stored when the provider returns one, and `dryRun` is true in log mode. | Never                                                                  |
| `skipped` | The channel was off, the person has no email or phone, or the channel isn't configured. `reason` says which.          | Never                                                                  |
| `failed`  | The provider returned an error, stored in `error`.                                                                    | Yes, on the next trigger, up to 3 attempts                             |
| `sending` | The send started and is not finished.                                                                                 | Only if the record is older than 5 minutes (the process died mid-send) |

A repeated webhook, a second confirmation or a repeated call therefore never messages anyone twice.

## Configuration

These are the variables to put in `.env.development` or `.env.production`.
`.env.example` lists all of them with comments.

```dotenv
# Links in invites
WEB_APP_URL=https://www.turfbuddie.com
BOOKING_HOLD_MINUTES=30

# Channels
ENABLE_WHATSAPP_NOTIFICATIONS=true
ENABLE_EMAIL_NOTIFICATIONS=true

# Events
NOTIFY_SPLIT_INVITE=true
NOTIFY_SPLIT_INVITE_ORGANIZER=true
NOTIFY_BOOKING_CONFIRMED=true
NOTIFY_ORDER_CLOSED=true
NOTIFY_GROUP_PAYMENT_LINK=true
NOTIFY_GROUP_REFUND=true
# Every message of a split / group order (pay links, confirmations, cancellations, refund
# notices) and the /api/split-payment emails: send (default) = WhatsApp + email; log = dry
# run, nothing is sent, one log line per member with name, phone, email and payment URL
# (development; elsewhere masked, without the URL).
SPLIT_PAYMENT_DELIVERY=send

# WhatsApp (HelloTick)
WHATSAPP_DELIVERY=hellotick            # log = dry run (written to the server log)
HELLOTICK_BASE_URL=https://panel.hellotick.in
HELLOTICK_API_KEY=<from the HelloTick panel>
HELLOTICK_NOTIFICATION_TEMPLATE_LANG=en
HELLOTICK_SPLIT_INVITE_TEMPLATE=split_invite_v1
HELLOTICK_SPLIT_ORGANIZER_TEMPLATE=split_organizer_v1
HELLOTICK_BOOKING_CONFIRMED_TEMPLATE=booking_confirmed_v1
HELLOTICK_BOOKING_CANCELLED_TEMPLATE=booking_cancelled_v1
HELLOTICK_GROUP_PAYMENT_TEMPLATE=group_payment_v1
HELLOTICK_GROUP_REFUND_TEMPLATE=group_refund_v1

# Email (SMTP)
EMAIL_DELIVERY=smtp                    # log = dry run
SMTP_HOST=smtp.example.com
SMTP_PORT=587
SMTP_USER=<user>
SMTP_PASSWORD=<password>
SMTP_FROM=bookings@turfbuddie.com
EMAIL_FROM_NAME=TurfBuddie
EMAIL_REPLY_TO=support@turfbuddie.com
EMAIL_SPLIT_INVITE_SUBJECT={organizerName} added you to a turf booking: pay {shareAmount}
EMAIL_GROUP_PAYMENT_SUBJECT=Complete Your Turf Booking Payment
EMAIL_GROUP_REFUND_SUBJECT=Turf Booking Cancelled - Your Refund Has Been Initiated
```

For local development without real deliveries, set `WHATSAPP_DELIVERY=log` and `EMAIL_DELIVERY=log`.
Every message is then written to the server log and recorded as `sent` with `dryRun: true`.
You can also use an Ethereal SMTP account; the server log shows a preview link for each email.

To switch a channel off, set `ENABLE_WHATSAPP_NOTIFICATIONS=false` or `ENABLE_EMAIL_NOTIFICATIONS=false`.
The deliveries are recorded as `skipped` with `reason: "disabled"`.
The WhatsApp switch also silences the older WhatsApp booking, refund and owner messages, and the email switch also silences the older split invite email.

HelloTick has no separate sender or channel id here.
The API key identifies the WhatsApp number that sends, just as for the existing OTP and booking messages.

## HelloTick templates

WhatsApp delivers plain text only within 24 hours of the recipient's last message to the business number.
New teammates usually haven't messaged that number, so production needs approved **utility** templates.
When a template name is empty, plain text is sent.
In each template, the body variables `{{1}}…{{n}}` must follow this order:

| Template                                                                                     | Variables                                                                                                                                                                                                                      |
| -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `HELLOTICK_SPLIT_INVITE_TEMPLATE`                                                            | 1 teammate name, 2 organizer name, 3 turf, 4 sport · format, 5 date, 6 time slots, 7 total, 8 split count, 9 **share**, 10 split breakdown, 11 the teammate's Razorpay Payment Link, 12 hold minutes, 13 deadline (India time) |
| `HELLOTICK_SPLIT_ORGANIZER_TEMPLATE`                                                         | 1 organizer name, 2 turf, 3 date, 4 time slots, 5 total, 6 split count, 7 members and shares, 8 organizer share, 9 where to pay ("the TurfBuddie app"), 10 hold minutes, 11 deadline                                           |
| `HELLOTICK_BOOKING_CONFIRMED_TEMPLATE` (falls back to `HELLOTICK_BOOKING_CUSTOMER_TEMPLATE`) | 1 name, 2 turf, 3 date, 4 time slots, 5 amount paid, 6 booking total, 7 booking id                                                                                                                                             |
| `HELLOTICK_BOOKING_CANCELLED_TEMPLATE`                                                       | 1 name, 2 turf, 3 date, 4 time slots, 5 status (`cancelled` / `expired`), 6 refund note                                                                                                                                        |
| `HELLOTICK_GROUP_PAYMENT_TEMPLATE`                                                           | 1 member name, 2 time slots, 3 total, 4 **share**, 5 member's Razorpay payment link, 6 deadline minutes                                                                                                                        |
| `HELLOTICK_GROUP_REFUND_TEMPLATE`                                                            | 1 member name, 2 reason, 3 group booking ID, 4 refund amount, 5 Razorpay refund ID, 6 refund status (`Processing` / `Processed`)                                                                                               |

Example body for `split_invite_v1`:

> Hi {{1}}, {{2}} added you to a turf booking at {{3}} ({{4}}) on {{5}}, {{6}}. Total {{7}} split between {{8}}: your share is {{9}}. {{10}}. Pay here: {{11}}. The slot is held for {{12}} minutes (until {{13}}); the booking is confirmed only when everyone has paid.

Example `sendTemplate` payload, as it is sent to `POST {HELLOTICK_BASE_URL}/api/send/template`:

```json
{
  "phone": "+919000000002",
  "template": {
    "name": "split_invite_v1",
    "language": { "code": "en" },
    "components": [
      {
        "type": "body",
        "parameters": [
          { "type": "text", "text": "Test Friend" },
          { "type": "text", "text": "Test User" },
          { "type": "text", "text": "Test Turf Alpha" },
          { "type": "text", "text": "Football · 7v7" },
          { "type": "text", "text": "Sun, 14 Mar 2027" },
          { "type": "text", "text": "9 AM - 10 AM" },
          { "type": "text", "text": "₹1,016.50" },
          { "type": "text", "text": "3" },
          { "type": "text", "text": "₹338.50" },
          {
            "type": "text",
            "text": "₹1,016.50 split equally between 3: ₹338.50 each, the organizer pays ₹339.50 (the extra ₹1 of rounding)"
          },
          { "type": "text", "text": "https://rzp.io/i/t1" },
          { "type": "text", "text": "30" },
          { "type": "text", "text": "4:30 pm, 1 Dec" }
        ]
      }
    ]
  }
}
```

## Verifying

- **Unit tests.** Run `npm test`.
  `tests/notifications.test.js` covers the message content, each channel switched on and off, the event switches, a missing optional email, a missing HelloTick key, dry-run mode, templates, a HelloTick outage followed by a retry, idempotency, and the confirmed and closed events.
  `tests/orders.test.js` checks that each order event fires exactly once.
- **Postman.**
  1. Set `WHATSAPP_DELIVERY=log` and `EMAIL_DELIVERY=log`.
  2. Run **Orders → C. SPLIT** up to **C3b. Notification status**.
  3. Check that `order.notifications` lists `split_invite` and `split_organizer` for both channels.
  4. Switch a channel off with `ENABLE_*_NOTIFICATIONS=false`, restart, and run it again. That channel's rows now show `skipped` with `reason: "disabled"`.
