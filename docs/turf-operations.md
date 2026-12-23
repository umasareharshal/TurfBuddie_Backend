# Turf owner and admin operations (hourly slots)

Owners (Partner App) and admins work on the **hourly grid** customers book: `Turfs/{id}.timeSlots`
entries with labels like `"9 AM - 10 AM"`. Every booking path writes there:

- online orders (`POST /api/orders`): `pending` holds, then `confirmed` once Razorpay's webhook (or
  the status check) confirms the payment
- slot bookings (`/api/turfs/:turfId/bookings`): mirrored per hour (`turfBookingId`)
- offline bookings and manual blocks (this module), the WhatsApp owner bot, the v1 API

So availability, bookings and revenue are read from one place and cannot disagree. Code:
`src/modules/turf-ops/`.

## Why online bookings did not show for owners

Customers pay through `POST /api/orders`, which writes `Turfs.timeSlots`. The Partner endpoints
under `/api/partners/me/turfs/:turfId/bookings` read only the newer `turfBookings` collection
(slot bookings), so paid online orders never appeared there, and no endpoint gave owners or
admins earnings. The payment side was already atomic: the webhook confirms the order and turns
the holds into `confirmed` entries in one Firestore transaction, so the slot was locked; it was
only invisible to owners. The endpoints below read `Turfs.timeSlots`.

Revenue is computed from the stored entries on each request (no separate counter), so it is
always in step with the bookings.

## Fixed: online bookings locked hours the owner saw as free (Dec 2026)

Stored entries have `monthSlot` without a year (`"20 Dec"`). The owner / admin schedule and
slot bookings inferred the year from when the entry was booked, but online checkout
(`POST /api/orders`, its confirmation in the webhook), the cart, the public availability
(`GET /api/turfs/:turfId/bookings`), the v1 API and the WhatsApp bot matched on day and month
only. A booking from last December therefore locked the same hour this December for customers,
while the owner's schedule showed it free (and could offline-book it). Every path now uses one
rule, `isOnBookingDate` (`src/modules/bookings/booking-date.js`): an entry takes an hour only on
the date it was booked for; entries without a booking date still count (safe side).

`GET /api/partners/me/turfs` counted today's bookings from the slot-booking collection only, so
paid online orders and offline bookings never showed in the owner's turf list. The counts now
come from `Turfs.timeSlots` like the ledger: `today: { bookings, online, offline, slotsBooked,
cancelled, revenue }` and `upcoming: { bookings, slotsBooked }`.

## Endpoints

Owner paths are under `/api/partners/me` (also `/api/owners/me`); admin paths under `/api/admin`.
Owners reach their own turfs only (another turf: 404); admins any turf.

| Endpoint                                       | Who          | What                                                                                                                                                             |
| ---------------------------------------------- | ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET …/turfs/:turfId/schedule?date=`           | owner, admin | Each hour `available`, `booked`, `held` (a checkout still being paid; frees itself) or `disabled`, with the booking or block, `canBook / canDisable / canEnable` |
| `POST …/turfs/:turfId/schedule/disable`        | owner, admin | `{ date, timeSlots, reason? }`: closes free hours. Booked or held: 409, nothing changes                                                                          |
| `POST …/turfs/:turfId/schedule/enable`         | owner, admin | `{ date, timeSlots }`: removes manual blocks only. Booked or held: 409                                                                                           |
| `POST …/turfs/:turfId/offline-bookings`        | owner, admin | Walk-in / phone booking, below                                                                                                                                   |
| `GET /api/partners/me/bookings`                | owner        | Bookings and revenue of the owner's turfs                                                                                                                        |
| `GET /api/admin/bookings`                      | admin        | Bookings and revenue of every turf (`ownerId` filter)                                                                                                            |
| `GET /api/partners/me/customers/lookup?phone=` | owner        | Registered user by exact mobile: `{ userUid, name, phone }`                                                                                                      |
| `GET /api/admin/turfs/customers/lookup?phone=` | admin        | Same, with email (name / email search: `GET /api/admin/users`)                                                                                                   |

Turf paths: owner `…` = `/api/partners/me`, admin `…` = `/api/admin` (e.g.
`/api/admin/turfs/:turfId/schedule`).

### Offline booking

```json
{
  "date": "2026-12-19",
  "timeSlots": ["6 PM - 7 PM", "7 PM - 8 PM"],
  "customer": {
    "type": "guest",
    "name": "Walk-in Player",
    "phone": "9876543210",
    "email": "p@example.com"
  },
  "payment": { "status": "paid", "method": "cash", "amount": 2400 },
  "notes": "Booked over phone call"
}
```

- `customer`: `{ "type": "registered", "userUid" }` (the booking also shows in their My Bookings)
  or `{ "type": "guest", name, phone, email? }`.
- `payment.status`: `paid` (method `cash | upi | card | online_transfer | other`, default `cash`)
  or `pay_at_venue` (shown as `due`). `amount` is the total; default: the turf's hourly price × hours.
- Free hours only: booked, held or disabled answers **409** with
  `error.details.unavailableSlots: [{ timeSlot, status }]`. Past dates, ended hours and dates beyond
  `TURF_BOOKING_WINDOW_DAYS`: 400.
- The check and the write are one Firestore transaction on the turf document, the same document
  online orders write, so an online checkout and an offline booking can never both get an hour.

### Bookings and revenue

`GET /api/partners/me/bookings` and `GET /api/admin/bookings`, filters (all optional): `from`, `to`
(YYYY-MM-DD, play date), `turfId`, `source` (`online | offline`), `paymentStatus`
(`paid | due | cancelled`), `status` (`confirmed | booked_offline | completed | cancelled`),
`ownerId` (admin), `limit` (default 200), `offset`.

```json
{
  "summary": {
    "bookings": 4,
    "slotsBooked": 6,
    "cancelled": 1,
    "turfsBooked": 1,
    "revenue": {
      "total": 5500,
      "online": 3500,
      "offline": 2000,
      "collected": 4700,
      "due": 800,
      "platformCommission": 175,
      "ownerEarnings": 5325
    },
    "byTurf": [
      {
        "turfId": "…",
        "turfName": "…",
        "ownerId": "…",
        "bookings": 4,
        "slotsBooked": 6,
        "revenue": {}
      }
    ]
  },
  "bookings": [
    {
      "id": "…",
      "turfId": "…",
      "turfName": "…",
      "date": "2026-12-19",
      "timeSlots": ["8 PM - 9 PM"],
      "slotCount": 1,
      "source": "online",
      "status": "confirmed",
      "customer": { "name": "…", "phone": "…", "email": "…", "userUid": "…", "type": "registered" },
      "payment": {
        "status": "paid",
        "method": "online",
        "amount": 1612,
        "platformCommission": 80.6,
        "ownerEarning": 1531.4,
        "transactionId": "pay_…"
      },
      "notes": null,
      "bookedBy": "customer",
      "bookedAt": "…"
    }
  ],
  "page": { "offset": 0, "limit": 200, "total": 5 }
}
```

- A booking groups its hours (`orderId`, `turfBookingId` or `offlineBookingId`).
- Online `amount` is what the customer paid (slot price + platform fee − discounts), as the order
  stores it; `ownerEarning` = amount − platform commission. Offline bookings have no commission.
- Unpaid checkouts (`pending`) and blocks are not bookings; cancelled bookings are listed (with
  `status=cancelled`) but not counted in revenue.

## Stored fields (new `Turfs.timeSlots` entries)

- Offline booking: `status: "booked_offline"`, `source: "offline"`, `offlineBookingId`,
  `transactionId: "offline_<id>"`, `price` (per hour, summing to the total), `commission: 0`,
  `payout`, `paymentStatus` (`paid | pay_at_venue`), `paymentMethod`, `customerName`,
  `customerPhone`, `customerEmail`, `userDetails`, `userUid` (registered uid or `"offline"`),
  `notes`, `bookedBy` (uid), `bookedByRole` (`owner | admin`), `collectedBy`, `paid`
  (`Collected by Owner` when the owner took the money).
- Manual block: `status: "blocked"` without `holdExpiresAt` / `splitGroupId`,
  `source: "manual_block"`, `blockedBy` (`owner | admin`), `blockedByUid`, `blockedVia`
  (`partner_app | admin_panel`), `blockReason`, `transactionId: "block_<id>"`.
- Slot-booking mirrors now also carry `commission` and `payout` (per booking).

## Settings

`TURF_SCHEDULE_START_HOUR` (default 6) and `TURF_SCHEDULE_END_HOUR` (default 23, exclusive): the
hours the schedule lists. Hours booked outside them are listed too.

## Owner profile and turf details

Under `/api/partners/me` (also `/api/owners/me`), owner token (admins pass; an admin has no
owner profile, so `/me/profile` is 404 for them). Another owner's turf answers 404.

| Endpoint                        | What                                                                                      |
| ------------------------------- | ----------------------------------------------------------------------------------------- |
| `GET /me/profile`               | Name, email, mobile, address fields, gender, dob, photo, turf count                       |
| `PATCH /me/profile`             | `{ name?, mobile?, area?, city?, state?, pincode?, gender?, dob? }`; `""` / `null` clears |
| `PUT /me/profile/photo`         | multipart `photo` (JPEG / PNG / WebP, min 200 px, max 5 MB); the old photo is deleted     |
| `GET /me/turfs`                 | The owner's turfs with today's and upcoming bookings (online + offline)                   |
| `GET /me/turfs/:turfId`         | One turf: listing fields, price, hours, amenities, images, slots, booking counts          |
| `PATCH /me/turfs/:turfId`       | Edit, below                                                                               |
| `PUT /me/turfs/:turfId/image`   | multipart `image`: the cover (`imageurl`); the replaced cover is deleted                  |
| `POST /me/turfs/:turfId/images` | multipart `image`: adds a gallery image (at most 10)                                      |

`PATCH /me/turfs/:turfId` accepts `name`, `address`, `city`, `coordinates`, `description`,
`price`, `availability` (label), `active`, `sport`, `formats`, `amenities`, `openHour` (0-23),
`closeHour` (1-24, after `openHour`; both `null` = platform default), `imageurl` (https URL or
`""`) and `images` (https URLs; removed ones that are our own Storage files are deleted). Email
(login), owner, rating, "top turf" and the partner API key stay admin-only (400).

Bookings are never touched: the update writes only these fields, in a transaction that reads
the turf document every booking path also reads and writes, so an edit and a booking can't
interleave. Existing bookings keep their hour and price (`notes` in the answer says so when the
price changes); pausing a turf (`active: false`) stops new bookings and keeps upcoming ones.
Narrowing the hours past an upcoming booking or hold answers **409** with
`error.details.bookingsOutsideHours: [{ date, timeSlot, status }]` and changes nothing. The day
schedule lists the turf's own hours when set (`turf.hours` in the schedule answer).

Who is notified (push + in-app list): an owner's offline booking, disabled or enabled hours go
to the admins (`ADMIN_NOTIFICATION_EVENTS`); an admin's go to the turf owner; a registered
customer gets their offline booking. See [push-notifications.md](push-notifications.md).
