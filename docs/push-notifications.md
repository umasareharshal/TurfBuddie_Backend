# Push notifications (FCM)

Every feature sends push notifications through Firebase Cloud Messaging: turf bookings, coaching trials and plans, Fill My Squad and tournaments.
Pushes use the same Firebase project as the backend's service account, so no extra key is needed.
A push never blocks or rolls back a booking, a payment or a refund.

Push comes on top of WhatsApp and email, it does not replace them.
For turf bookings it is a third channel of the [order notifications](notifications.md).
Coaching, refunds and tournaments push next to their existing WhatsApp messages.
Fill My Squad and the reminders send push only.

## What the apps do

### 1. Save the FCM token at login (already done)

The apps already write the device's FCM token to the profile in Firestore at login, and the backend reads it from there.
No backend call is needed.

| App            | Where the token is stored                             |
| -------------- | ----------------------------------------------------- |
| Player / coach | `users/{uid}.fcmToken` or `users/{uid}.fcmTokens[]`   |
| Turf owner     | `owners/{uid}.fcmToken` or `owners/{uid}.fcmTokens[]` |

Both field names are read.
Keep the stored token current: write it again when FCM gives the app a new one (`onNewToken`).
Tokens that FCM reports as dead (app uninstalled, token rotated) are removed from these fields automatically.

### 2. Remove the token at logout (required)

Before signing out, remove this phone's token from the profile:

```kotlin
// Before FirebaseAuth.signOut()
db.collection("users").document(uid)          // "owners" in the owner app
  .update("fcmTokens", FieldValue.arrayRemove(token))
// If the app stores the single field instead: .update("fcmToken", FieldValue.delete())
```

Without this, when user A logs out and user B logs in on the same phone, the token stays on both profiles.
A's pushes (bookings, refunds, trial updates) then appear on B's phone.

### 3. Optional: the backend endpoints

The same can be done through the backend instead of writing Firestore directly.
A token registered here belongs to the last account that registered it, so a new login on the phone takes it over automatically, even if the old profile still has it.

```http
POST /api/notifications/push-tokens
Authorization: Bearer <Firebase ID token>

{ "token": "<FirebaseMessaging.getToken()>", "platform": "android", "app": "player" }
```

- `platform`: `android`, `ios` or `web`; `app` (optional): `player`, `owner` or `coach`.
- Answer: `201 { "registered": true }`.
- An account keeps at most `PUSH_MAX_DEVICES_PER_USER` devices (10 by default); one more drops the least recently seen.

`DELETE /api/notifications/push-tokens` with `{ "token": "..." }` removes it at logout.
The answer is `{ "removed": true }`, or `false` when the token is not registered to the caller; another account's device is never removed.

`POST /api/notifications/push-tokens/test` pushes "TurfBuddie notifications are on ✅" to every device of the caller, whichever way the token was saved.
This is the quickest way to check a phone.
The answer looks like `{ "status": "sent", "devices": 1, "dryRun": false }`, or `skipped` with a `reason` such as `"no device"`.

### 4. Show and open the notification

Each push has a `notification` (title and body) and string `data`:

- `data.type` is the event name in the tables below.
- `data.screen` is the screen to open.
- The ids for that screen are in the other keys.

| `screen`           | Opens                                             | Keys                                |
| ------------------ | ------------------------------------------------- | ----------------------------------- |
| `order`            | A turf booking (`GET /api/orders/:orderId`)       | `orderId`, sometimes `paymentUrl`   |
| `owner_booking`    | Owner app: the new booking                        | `orderId`, `turfId`                 |
| `trial`            | Customer: a coaching trial                        | `trialId`                           |
| `coach_trial`      | Coach dashboard: a trial                          | `trialId`                           |
| `enrollment`       | Customer: a coaching plan                         | `enrollmentId`                      |
| `coach_enrollment` | Coach dashboard: a student's plan                 | `enrollmentId`                      |
| `squad_listing`    | The player's own Fill My Squad listing            | `listingId`                         |
| `squad_picked`     | Captain: the players they picked                  | `listingId`, `inviteId`             |
| `squad_invites`    | Player: Fill My Squad > Invites (accept / reject) | `inviteId`, `listingId`             |
| `squad_browse`     | Captain: browse available players                 | `inviteId`, `listingId`             |
| `owner_tournament` | Owner app: a tournament at their turf             | `tournamentId`, `teamId`            |
| `tournament`       | A tournament and the team                         | `tournamentId`, `teamId` (if known) |
| `payments`         | Payments / refunds                                | `paymentId`                         |
| `home`             | Home (test push)                                  |                                     |

When `paymentUrl` is present (a split teammate's or group member's own Razorpay Payment Link), the app can open it directly.

Android: create a notification channel with id `turfbuddie_default` (`PUSH_ANDROID_CHANNEL_ID`) and high importance, before the first push.
Pushes are sent with high priority and the default sound, on both Android and iOS.

## Events

### Turf bookings (Orders API)

| `type`                   | Who                                                                       | When                                                                                              | Example title              |
| ------------------------ | ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- | -------------------------- |
| `split_invite`           | Each teammate                                                             | A SPLIT booking is created                                                                        | Pay your share: ₹338.50    |
| `group_payment_link`     | Every group member                                                        | A group booking is created                                                                        | Pay your share: ₹200       |
| `split_share_paid`       | The organizer                                                             | A teammate paid (not for the organizer's own payment, nor the last one: the confirmation follows) | Rahul paid ₹338.50         |
| `split_payment_reminder` | Unpaid members (pay now) and the organizer, if they paid (who is missing) | `SPLIT_PAYMENT_REMINDER_MINUTES` before the hold ends                                             | 10 min left to pay ₹338.50 |
| `booking_confirmed`      | FULL: the player. SPLIT: everyone                                         | The booking is confirmed                                                                          | Booking confirmed ✅       |
| `owner_new_booking`      | The turf owner                                                            | The booking is confirmed                                                                          | New booking: Green Arena   |
| `order_closed`           | As for WhatsApp ([notifications.md](notifications.md))                    | Cancelled or expired                                                                              | Booking expired            |
| `late_payment_refund`    | The late payer                                                            | Paid after the booking closed                                                                     | Payment refunded           |
| `group_refund_initiated` | A group member who paid                                                   | Their refund was accepted by Razorpay                                                             | Refund of ₹200 started     |
| `payment_refunded`       | The payer                                                                 | Any other automatic refund (a slot taken while paying, a duplicate payment)                       | Refund of ₹1,000 started   |
| `booking_reminder`       | Every player of a confirmed booking                                       | `BOOKING_REMINDER_MINUTES` before the first slot                                                  | Game at 6:00 pm 🏟️         |

The organizer's split summary has no push, because the organizer has just made the booking in the app.

### Coaching trials

| `type`                         | Who          | When                                                                                                  |
| ------------------------------ | ------------ | ----------------------------------------------------------------------------------------------------- |
| `trial_booked_customer`        | The customer | A free trial is booked, or a paid one is paid                                                         |
| `trial_booked_coach`           | The coach    | Same                                                                                                  |
| `trial_proposed`               | The customer | The coach proposed another time                                                                       |
| `trial_changed_coach`          | The coach    | The customer rescheduled, cancelled, accepted or declined                                             |
| `trial_cancelled`              | The customer | Cancelled by anyone, with the refund if there is one                                                  |
| `trial_reminder_customer`      | The customer | Before the trial (`npm run coaching:jobs`)                                                            |
| `trial_reminder_coach`         | The coach    | Same                                                                                                  |
| `trial_completed_customer`     | The customer | The trial is completed (by the coach, or automatically): see the coach's plans; `data.coachId` is set |
| `trial_outcome_reminder_coach` | The coach    | The trial ended an hour ago and isn't marked completed or no-show (`npm run coaching:jobs`)           |

### Coaching plans

| `type`                    | Who          | When                                     |
| ------------------------- | ------------ | ---------------------------------------- |
| `plan_purchased_customer` | The customer | A plan or renewal is paid                |
| `plan_new_student_coach`  | The coach    | A new student's first payment            |
| `plan_renewal_reminder`   | The customer | The plan is about to end                 |
| `plan_payment_failed`     | The customer | The payment did not go through           |
| `plan_refunded`           | The customer | The plan could not be completed          |
| `plan_session_cancelled`  | The customer | The coach cancelled a session (or leave) |
| `plan_makeup_scheduled`   | The customer | An extra session was scheduled           |
| `plan_cancelled`          | The customer | The plan was cancelled                   |
| `plan_student_left_coach` | The coach    | Same                                     |

The customer is the trial's or plan's `userUid`; the coach is the account in `coaches/{coachId}.uid`.
The TurfBuddie team alerts stay WhatsApp only.

### Fill My Squad

| `type`                  | Who         | When                                                                   |
| ----------------------- | ----------- | ---------------------------------------------------------------------- |
| `squad_invite`          | The player  | A captain invited them (open Invites to accept or reject)              |
| `squad_invite_accepted` | The captain | The player accepted: their phone and WhatsApp are now shown            |
| `squad_invite_rejected` | The captain | The player declined                                                    |
| `squad_outcome`         | The player  | The captain reported played (with points and rating) or no-show        |
| `squad_report_reminder` | The captain | The game window is over and no outcome was reported (up to 48 h after) |

The invite pushes only point to the app. The player accepts or rejects in Fill My Squad
(`GET /api/squad/invites/incoming`, `POST /api/squad/invites/:inviteId/accept | reject`), never
from the push. The player's phone and WhatsApp are returned to the captain only after accepting.

### Tournaments

| `type`                          | Who                                            | When                                                    |
| ------------------------------- | ---------------------------------------------- | ------------------------------------------------------- |
| `tournament_registered`         | The account that registered the team           | The registration is paid and the team is in             |
| `owner_tournament_registration` | The owner of the tournament's turf (owner app) | A team's registration is paid (once per payment)        |
| `payment_refunded`              | Same                                           | The registration was refunded (full, duplicate payment) |
| `tournament_reminder`           | Every registered team                          | `TOURNAMENT_REMINDER_HOURS` before the start            |

The turf owner is the tournament's `ownerId`, set from `turfId` when an admin creates the
tournament (`POST /api/tournaments { turfId }`) or links it later
(`PATCH /api/tournaments/:id/turf { turfId }`). A tournament without a turf notifies no owner.

Registrations made before registrations had an owner have no account on them.
For those, the push goes to the account with the captain's phone number, if there is one.

### Turf owner, admin and account events

| `type`                         | Who                                                         | When                                                         |
| ------------------------------ | ----------------------------------------------------------- | ------------------------------------------------------------ |
| `turf_booking_confirmed`       | The player                                                  | A slot booking (Partner App slots) is confirmed              |
| `owner_turf_booking`           | The turf owner                                              | Same                                                         |
| `turf_booking_cancelled`       | The player                                                  | Their slot booking was cancelled (with the refund started)   |
| `owner_turf_booking_cancelled` | The turf owner                                              | The player cancelled a slot booking                          |
| `offline_booking_created`      | The registered customer; the owner (admin booked) or admins | An offline booking was made                                  |
| `turf_slots_disabled`          | The owner (an admin closed hours) or admins (the owner did) | Hours were closed                                            |
| `turf_slots_enabled`           | Same                                                        | Hours were opened again                                      |
| `refund_completed`             | The payer                                                   | Razorpay processed a refund (any purpose, and Orders shares) |
| `account_deletion_requested`   | Every admin                                                 | An account asked to be deleted                               |
| `account_deletion_status`      | The account holder                                          | Request received, approved, declined, completed, cancelled   |

Admins are the accounts in the `admins` collection; which owner-side events they get is
`ADMIN_NOTIFICATION_EVENTS`. Coach pushes (trials, plans) are stored with role `coach`.
New `screen` values: `turf_booking`, `owner_schedule`, `bookings`, `account_deletion`,
`admin_account_deletion`.

## In-app notification list

Every push leaves the server through one function, `pushProvider.send`
(`providers/push.provider.js`). It stores the notification for its recipient, then pushes it,
then records the outcome on it. It is stored whether or not the account has a device or push is
switched off. There is no other FCM call in the code.

One document per push and recipient: `notificationInbox/{uid}/items/{id}`, where `uid` is the
recipient's Firebase Auth uid (the same uid as the token that reads it).

| Field                         | Meaning                                                                                                |
| ----------------------------- | ------------------------------------------------------------------------------------------------------ |
| `recipientId`, `recipientUid` | The account (same value; `recipientUid` is the older name)                                             |
| `recipientRole`               | Stored as `user \| owner \| coach \| admin`; the API shows `user \| turf_owner \| coach \| turf_admin` |
| `type`                        | The event (= `data.type` of the push)                                                                  |
| `title`, `body`, `screen`     | As pushed                                                                                              |
| `data`                        | The push data (ids for the screen)                                                                     |
| `ref`                         | Ids the event is about (`orderId`, `tournamentId`, ...); `metadata` in the API                         |
| `read`, `isRead`, `readAt`    | Read state (`read` and `isRead` are always written together)                                           |
| `pushStatus`                  | `pending` (stored, push not finished), then `sent \| partial \| failed \| skipped`                     |
| `createdAt`, `expireAt`       | When it was stored; when a TTL policy may delete it (`NOTIFICATION_RETENTION_DAYS`)                    |

- **Never twice.** The document id comes from the delivery's dedup key: `{once key}:{uid}`, or
  `{order delivery id}:{uid}` for turf bookings. A webhook retry, a repeated job or a retried
  failed delivery finds the stored notification and adds nothing. A tournament registration
  stores `tournament_reg:{registrationId}:user:{playerUid}` and
  `tournament_reg:{registrationId}:turf_owner:{ownerUid}`: two separate documents.
- **Unread count.** `notificationInbox/{uid}` keeps `unreadCount`, changed in the same batch or
  transaction as the items.
- **Opening a push.** The push carries the stored id as `data.notificationId`, so the app can mark
  it read when it is opened.
- **Not stored:** the test push. `ENABLE_NOTIFICATION_INBOX=false` stops storing.
- **TTL:** add a Firestore TTL policy on the `items` collection group's `expireAt` to delete old
  notifications.

| Endpoint                              | What                                                                                                  |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `GET /api/notifications`              | `?limit=1-100 (20)&cursor=&unreadOnly=true (or unread=true)&role=user\|turf_owner\|coach\|turf_admin` |
| `GET /api/notifications/unread-count` | `{ unreadCount }`                                                                                     |
| `PATCH /api/notifications/:id/read`   | `{ read?: true \| false }` (no body = read)                                                           |
| `POST /api/notifications/read-all`    | `{ role? }`: `{ updated, unreadCount }`                                                               |
| `DELETE /api/notifications/:id`       | `{ deleted: true, unreadCount }`                                                                      |

`role` also accepts the stored names `owner` and `admin`.

The list is latest first (`createdAt` descending; every stored notification has a `createdAt`).
`meta`: `{ limit, cursor, nextCursor, hasMore, unreadCount, total }`; pass `meta.nextCursor` as
`cursor` for the next page. `total` is the number of notifications (unread ones with
`unreadOnly`; `null` with a `role` filter). Filters are applied while reading (no composite
index: each account's list is its own subcollection, ordered by one field), at most 500
notifications per request. A filtered page may therefore come back shorter than `limit` with
`hasMore: true`; keep following `nextCursor`.

Each account reads only its own subcollection (`notificationInbox/{token uid}`), so nobody can
list another account's notifications; another account's id answers 404. One account that is
both a player and a turf owner has both kinds in one list: each app passes its `role`.

## Account deletion requests

`POST /api/account/deletion-request { reason? }` (any logged-in account) records a `pending`
request in `accountDeletionRequests/{uid}` and notifies the admins; `GET` shows it, `DELETE`
withdraws a pending one. Admins: `GET /api/admin/account-deletions?status=&limit=&cursor=` and
`PATCH /api/admin/account-deletions/:uid { status: approved | rejected | completed, note? }`
(pending → approved / rejected, approved → completed / rejected). The account holder is told at
every step. The data itself is deleted by an admin per the retention policy (bookings and
payments are kept for accounting), who then marks the request completed.

## Who receives a push

A push goes to every device of one account:

- The token the app saved on the profile at login: `users/{uid}.fcmToken` and `fcmTokens[]`, or `owners/{uid}.fcmToken` / `fcmTokens[]` for the owner app.
- Any device registered through `POST /api/notifications/push-tokens`, stored in `pushTokens/{sha256(token)}` as `{ uid, token, platform, app, createdAt, updatedAt }`.
  A profile token that another account has registered there is skipped.

A split teammate or a tournament captain who was typed in by phone number is matched to the account with that phone.
Someone without an account or a device is recorded as `skipped` (`"no account"` or `"no device"`), never as a failure.

When FCM says a token is dead (the app was uninstalled or the token rotated), the token is deleted from the profile field or from `pushTokens`, so it is not tried again.

## Never twice

- **Turf bookings:** like WhatsApp and email, each push is claimed first in `notificationDeliveries`.
  The document id is `{orderId}_{event}_{recipient}_push`; `split_share_paid` uses `0-from-{payer}` as the recipient.
  `GET /api/orders/:id` lists them in `order.notifications` with `channel: "push"`.
- **Squad, tournaments, refunds and reminders:** claimed as `notificationDeliveries/push_{key}_{uid}`.
  The key is, for example, `squad_invite_accepted_{inviteId}`, `refund_{paymentId}`, `tournament_reg:{registrationId}:user` or `tournament_reminder_{tournamentId}_{teamId}`.
  Webhook retries and repeated job runs therefore push nothing new.
- **Coaching:** the push is sent exactly where the WhatsApp message is, which already happens once per change.
  A rescheduled trial gets a new reminder.

## Reminders job

```bash
npm run notifications:jobs     # every 5 minutes once deployed (like payments:jobs)
```

It sends the split payment, game, squad report and tournament reminders above.
Coaching trial and plan reminders stay in `npm run coaching:jobs`.
Run it every 5 minutes: the split payment reminder has a 10-minute window.

## Configuration

```dotenv
ENABLE_PUSH_NOTIFICATIONS=true        # false = every push is skipped ("disabled")
PUSH_DELIVERY=fcm                     # log = write pushes to the server log (refused in production)
PUSH_ANDROID_CHANNEL_ID=turfbuddie_default
PUSH_MAX_DEVICES_PER_USER=10
BOOKING_REMINDER_MINUTES=120          # 0 = off
SPLIT_PAYMENT_REMINDER_MINUTES=10     # 0 = off
TOURNAMENT_REMINDER_HOURS=24          # 0 = off
SQUAD_REPORT_REMINDER=true
```

`SPLIT_PAYMENT_DELIVERY=log` (a dry run of split payment messages) also holds back the split and group pushes.

## Code

| File                                                   | Role                                                                     |
| ------------------------------------------------------ | ------------------------------------------------------------------------ |
| `src/modules/notifications/providers/push.provider.js` | FCM channel: multicast to one person's devices, dead token clean-up      |
| `src/modules/notifications/push-recipients.js`         | Which devices: profile tokens, registered tokens, account by phone       |
| `src/modules/notifications/push-tokens.repository.js`  | `pushTokens`: register (move between accounts, device limit), unregister |
| `src/modules/notifications/push-messages.js`           | Title, body and `data` of every push                                     |
| `src/modules/notifications/push-notifications.js`      | Dispatcher for coaching, squad, tournaments and reminders (`once`)       |
| `src/modules/notifications/order-notifications.js`     | Turf bookings: push as the third channel, and the push-only order events |
| `src/modules/notifications/reminder-jobs.js`           | The reminders job                                                        |
| `src/modules/notifications/notifications.routes.js`    | `/api/notifications/push-tokens` endpoints                               |

## Verifying

- **Unit tests:** `npm test`.
  `tests/notifications.test.js` covers the push content and `data`, profile tokens, tokens moving between accounts, the device limit, dead token clean-up, the switches, once-only delivery, the push-only order events, coaching, refunds, tournaments and reminder timing.
  `tests/push-api.test.js` covers the endpoints, and `tests/squad.test.js` the squad pushes.
- **Without a phone:**
  1. Set `PUSH_DELIVERY=log` and restart.
  2. Give the test user a token: any 20+ character string in `users/{uid}.fcmTokens` on DEV, or register one in Postman (**Push notifications → 1**).
  3. Run **2. Send me a test push**, or any booking flow; each push appears in the server log with its title, body and data.
- **On a phone:** log in on the app (it saves its token), then run **2. Send me a test push** with that user's ID token.
