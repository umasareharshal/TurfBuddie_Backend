# Firestore structure

Diagrams of the TurfBuddie Firestore database, built from the read-only production scan in [db-schema.md](db-schema.md) and from how the code links documents. Firestore has no foreign keys: every `FK` below is a document id stored in a field, and nothing enforces it.

Only the main fields are shown. See [db-schema.md](db-schema.md) for every field, type and presence percentage.

## 1. Accounts, turfs and bookings

Bookings are **not** a collection. Each booking is a map inside the `Turfs/{id}.timeSlots` array (shown as `BOOKING`).

```mermaid
erDiagram
  FIREBASE_AUTH ||--o| users : "uid = doc id"
  FIREBASE_AUTH ||--o| owners : "uid = doc id"
  FIREBASE_AUTH ||--o| admins : "uid = doc id"
  owners ||--o{ Turfs : "Turfs.ownerId"
  Turfs ||--o{ BOOKING : "embedded in timeSlots[]"
  users ||--o{ BOOKING : "BOOKING.userUid"
  users ||--o| loyalty_points : "doc id = user uid"
  users ||--o{ loyalty_history : "userId"
  users ||--o{ referrals : "referrerId / refereeId"

  FIREBASE_AUTH {
    string uid PK "Firebase Authentication user"
  }
  users {
    string uid PK "doc id"
    string name
    string email
    string mobile "legacy: phone, phoneNumber"
    string role "user / owner"
    string referralCode
    string city
    string state
    timestamp createdAt
  }
  owners {
    string uid PK "doc id"
    string name
    string email
    string phone "legacy: phoneNumber"
    string turfID "legacy turf link"
    array turfs "legacy turf ids"
  }
  admins {
    string uid PK "doc id"
    string email
    timestamp grantedAt
  }
  Turfs {
    string id PK "doc id"
    string name
    string address
    string city
    number price "string in old docs"
    number rating
    boolean active
    string ownerId FK "owners"
    geopoint location
    array sport
    array formats
    array amenities
    array timeSlots "bookings, avg 24, max 65"
  }
  BOOKING {
    string timeSlot "9 AM - 10 AM"
    string daySlot "Friday, or 23 in old docs"
    string monthSlot "23 May, no year"
    string status "confirmed, booked_offline, blocked, cancelled"
    string userUid FK "users, or text for offline"
    number price
    number commission "old docs: commision"
    number payout
    string paid "Paid to Owner, Not Paid to Owner, Collected by Owner"
    string transactionId "Razorpay payment id"
    string splitGroupId FK "splitGroups"
    string source "admin, whatsapp_owner"
    timestamp bookingDate "or ISO string"
  }
  loyalty_points {
    string uid PK "doc id = user uid"
    number balance
  }
  loyalty_history {
    string id PK
    string userId FK "users"
    number amount
    string type "credit / debit"
    string reason
    timestamp timestamp
  }
  referrals {
    string id PK
    string referrerId FK "users"
    string refereeId FK "users"
    string code
    string status
    timestamp timestamp
  }
```

## 2. Payments, split payments and tournaments

`pendingOrders` and `splitGroups` are **legacy**: the old `/api/payment` checkout and `/api/split-payment` that wrote them were retired (turf bookings now go through `orders`, see [orders-api.md](orders-api.md)). Existing documents are kept for history; a late payment for one is refunded by the webhook.
`pendingRegistrations/{registrationId}` is the registration record; registrationId = the id of its payment on the payments platform (`payments`, purpose `tournament_registration`; documents written before that are keyed by the Razorpay order id).
When the payment is captured the registration becomes a team with the same id and is **kept** (listed by `GET /api/tournaments/my-registrations`) with `status` `registered` and `teamId`; `refunded` (full, closed, second team: refunded automatically) or `expired` (never paid). Registrations made since login became required carry the owner's `userUid`; older documents have neither `userUid` nor `status`.

```mermaid
erDiagram
  users ||--o{ pendingOrders : "userUid"
  Turfs ||--o{ pendingOrders : "turfId"
  pendingOrders ||--o{ BOOKING : "becomes, after payment"
  users ||--o{ splitGroups : "organizerUid"
  Turfs ||--o{ splitGroups : "turfId"
  splitGroups ||--|{ SPLIT_MEMBER : "members[]"
  splitGroups ||--o{ BOOKING : "BOOKING.splitGroupId"
  Tournaments ||--o{ teams : "subcollection"
  Tournaments ||--o{ pendingRegistrations : "tournamentId"
  pendingRegistrations ||--o| teams : "becomes, after payment"

  pendingOrders {
    string orderId PK "Razorpay order id"
    string turfId FK "Turfs"
    string userUid FK "users"
    array timeSlots "legacy: slots"
    string daySlot
    string monthSlot
    number amount
    number splitCount
    string status "pending"
    map userDetails
    string createdAt "ISO string or timestamp"
  }
  splitGroups {
    string id PK
    string turfId FK "Turfs"
    string organizerUid FK "users"
    array timeSlots
    string daySlot
    string monthSlot
    number totalAmount
    number perPersonAmount
    number collectedAmount
    array members
    string status "pending, expired"
    string expiresAt "ISO string, 30 min"
  }
  SPLIT_MEMBER {
    string uid FK "users, optional"
    string name
    string phone
    string email
    number amount
    string status
    string orderId "Razorpay order id"
    string paymentLinkId "Razorpay Payment Link id"
    string paymentLinkUrl "direct Razorpay pay URL"
  }
  Tournaments {
    string id PK
    string name
    string sport "cricket"
    string venue
    number teamSize
    number maxTeams
    number registeredTeams
    number registrationFee
    number prizePool
    string status
    timestamp startDate
    timestamp endDate
  }
  teams {
    string id PK
    string tournamentId FK "Tournaments"
    string teamName
    string captainName
    string captainPhone
    array players "phone, or Phone in old docs"
    number amount
    timestamp registeredAt
  }
  pendingRegistrations {
    string orderId PK "Razorpay order id = registrationId"
    string tournamentId FK "Tournaments"
    string userUid FK "users (new registrations)"
    string status "pending, registered, refunded"
    string teamId "set when registered"
    string paymentId
    string teamName
    string captainName
    string captainPhone
    array players "strings or maps"
    number amount
    string createdAt "ISO string"
  }
  users {
    string uid PK
  }
  Turfs {
    string id PK
  }
  BOOKING {
    string timeSlot
  }
```

## 3. WhatsApp bot (HelloTick)

Sessions are keyed by the WhatsApp phone number. The other collections are logs written by the webhook and chatbot.

```mermaid
erDiagram
  whatsappSessions }o--o| owners : "ownerId"
  whatsappSessions }o--o| Turfs : "ownerTurfId, selectedTurf.id"
  pendingWhatsAppBookings }o--|| Turfs : "turfId"
  whatsappChatLogs }o--o| Turfs : "data.turfId"

  whatsappSessions {
    string phone PK "doc id"
    string lastCommand
    string waitingFor
    string ownerId FK "owners"
    string ownerTurfId FK "Turfs"
    boolean ownerVerified
    map selectedTurf
    number updatedAt "epoch ms"
  }
  pendingWhatsAppBookings {
    string id PK
    string phone
    string turfId FK "Turfs"
    string timeSlot
    string daySlot "23"
    string monthSlot "Jun"
    string refCode
    string paymentLink
    string status "pending_payment"
    string createdAt "ISO string"
  }
  whatsappChatLogs {
    string phone
    string step
    string message
    map data
    string timestamp "ISO string"
  }
  whatsappIncomingMessages {
    string from
    string text
    string type
    number timestamp "epoch ms"
    string processedAt "ISO string"
  }
  whatsappProcessedMessages {
    string messageId PK "doc id"
    string phone
    timestamp processedAt
  }
  whatsappWebhookEvents {
    string event
    map payload
  }
  whatsappWebhookErrors {
    string event
    string error
    map payload
  }
  owners {
    string uid PK
  }
  Turfs {
    string id PK
  }
```

## Collections at a glance

| Collection                  | Docs in prod | Doc id is           | Area                      |
| --------------------------- | ------------ | ------------------- | ------------------------- |
| `users`                     | 233          | Firebase Auth uid   | Accounts                  |
| `owners`                    | 10           | Firebase Auth uid   | Accounts                  |
| `admins`                    | 3            | Firebase Auth uid   | Accounts                  |
| `Turfs`                     | 7            | auto id             | Turfs + embedded bookings |
| `loyalty_points`            | 50           | user uid            | Loyalty                   |
| `loyalty_history`           | 58           | auto id             | Loyalty                   |
| `referrals`                 | 1            | auto id             | Loyalty                   |
| `pendingOrders`             | 90           | Razorpay order id   | Payments                  |
| `splitGroups`               | 8            | auto id             | Payments                  |
| `Tournaments` (+ `teams`)   | 2            | auto id             | Tournaments               |
| `pendingRegistrations`      | 47           | Razorpay order id   | Tournaments               |
| `whatsappSessions`          | 11           | phone number        | WhatsApp                  |
| `pendingWhatsAppBookings`   | 7            | auto id             | WhatsApp                  |
| `whatsappChatLogs`          | 261          | auto id             | WhatsApp logs             |
| `whatsappIncomingMessages`  | 306          | auto id             | WhatsApp logs             |
| `whatsappProcessedMessages` | 285          | WhatsApp message id | WhatsApp logs             |
| `whatsappWebhookEvents`     | 447          | auto id             | WhatsApp logs             |
| `whatsappWebhookErrors`     | 29           | auto id             | WhatsApp logs             |
| `chats`                     | 2            | auto id             | Not used by the code      |
| `carts` (new)               | 0            | user uid            | Checkout                  |
| `Coupons` (new)             | 0            | upper-case code     | Checkout                  |
| `couponRedemptions` (new)   | 0            | hold ref            | Checkout                  |
| `orders` (new)              | 0            | auto id             | Orders API                |

New collections (written by this backend, see README "Cart, coupons and loyalty discounts"):

- `carts/{uid}`: `turfId, turfName, sport, format, bookingDate, daySlot, monthSlot, timeSlots[], couponCode, pointsToUse, redeemPoints, createdAt, updatedAt, expiresAt` (ISO strings). No prices are stored.
- `Coupons/{CODE}`: `code, description, type (flat | percent), value, maxDiscount, minOrderAmount, active, validFrom, validUntil, usageLimit, perUserLimit, turfIds[], usedCount, holds`.
- `couponRedemptions/{ref}`: one per confirmed use: `code, userUid, ref, discount, turfId, paymentId, overLimit?, redeemedAt`.
- `loyalty_points/{uid}.holds` and `Coupons/{CODE}.holds`: `{ [ref]: { points | userUid, expiresAt } }`, reservations of checkouts being paid. `ref` is `order_<orderId>` (older checkouts used `booking_<razorpayOrderId>` or `split_<groupId>`). Expired entries are ignored and pruned on the next write.
- `pendingOrders` gain `discountHoldRef` and `pricing.couponCode / couponDiscount`; `splitGroups` gain `discounts`.
- `orders/{orderId}` (Orders API, see docs/orders-api.md): `userUid, cartId, paymentMode (full | split), status, open, turfId, turfName, sport, format, bookingDate, daySlot, monthSlot, timeSlots[], userDetails {fullName, email, phone}, pricing, amountPaise, currency, discountHoldRef, splitGroupId, splitLink, shares[] {index, role, name, phone, email, uid, amountPaise, status, razorpayOrderId, razorpayPaymentId, authorizedAmountPaise, authorizedAt, capturedAt, captureAttempts, captureError, failureReason, failedAt, failedPaymentIds[], uncapturedPaymentIds[], releasedPaymentIds[], releaseAttempts {paymentId: n}, releaseClaimedAt {paymentId: iso}, releaseError, refundId, refundStatus (pending | initiated | processed | failed), refundError, refundAttempts, refundedAt, refundAmountPaise, refundInitiatedAt, refundClaimedAt, refundCheckedAt, failedRefundIds[], paymentLinkId, paymentLinkUrl, paymentLinkStatus}, splitChannel (checkout | payment_link), razorpayOrderIds[], razorpayPaymentIds[], paymentLinkIds[], captureState, captureStartedAt, holdExpiresAt, captureExpiresAt, confirmedAt, cancelledAt, cancelReason, expiredAt, failureReason, settlement, createdAt, updatedAt` (dates as ISO strings). Its slot holds are `Turfs.timeSlots` entries with `status: "pending"`, `orderId` and `holdExpiresAt`; reservations use the ref `order_<orderId>`. Group bookings (docs/group-bookings.md) have `splitChannel: "payment_link"`, `splitGroupId` = the `GRP…` group booking id, one Razorpay Payment Link per share (`paymentLinkId` / `paymentLinkUrl`) and an empty `razorpayOrderIds` until a link is paid; the refund fields above are written only for them and for refunds made after this change (older shares simply lack them).
- `notificationDeliveries/{orderId}_{event}_{recipientIndex}_{channel}`: `orderId, event (split_invite | split_organizer | booking_confirmed | order_closed), recipientIndex, recipientRole, channel (whatsapp | email), status (sending | sent | failed | skipped), attempts, messageId, template, dryRun, reason, error, createdAt, updatedAt, sentAt`. Claimed in a transaction before sending, so nobody is messaged twice.
- `paymentEvents/{gateway}_{eventId}`: webhook deliveries already processed (or being processed), so a redelivery is handled once.
- `payments/{paymentId}`: one payment attempt on the payments platform (`purpose, referenceId, userUid, amountPaise, currency, breakdown, gateway, gatewayOrderId, gatewayPaymentId, status, refunds[], expiresAt`), see `src/modules/payments/payment.model.js`.
- `ledgerEntries/{id}`: append-only money journal in paise (`kind (payment | refund | reversal), account (customer | commission | platform_fee | payee:<type>:<id>), amountPaise, purpose, referenceId, paymentId | orderId, gatewayPaymentId, createdAt`). Written by the payments platform and by orders (docs/orders-api.md, "Ledger").

The code also reads `Bookings`, `tournaments`, `players`, top-level `teams`, `whatsappOtps`, `whatsappWebhookLogs` and `whatsappEvents`, but none of them exist in production.
