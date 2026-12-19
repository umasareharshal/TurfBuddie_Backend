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
