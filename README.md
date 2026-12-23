# TurfBuddie Backend (Node.js)

REST API for TurfBuddie, built with **Node.js and Express**, in plain JavaScript using ES Modules (`import` / `export`).
This service replaces the API routes in the Next.js app (`Turf-Buddie-Web/app/api/**`). The routes are being migrated here module by module.

## Tech stack

| Concern         | Choice                                                   |
| --------------- | -------------------------------------------------------- |
| Runtime         | Node.js 22 LTS (`^22.12.0`) or 24+                       |
| Language        | JavaScript (ES Modules), no build step                   |
| HTTP framework  | Express 5 (async errors are caught automatically)        |
| Validation      | Zod (request validation and env validation)              |
| Database / auth | Firebase Admin SDK (Firestore, Auth, Storage)            |
| Logging         | Pino + pino-http, readable one-line text (JSON optional) |
| Security        | Helmet, CORS allow-list, body size limits                |
| Quality         | ESLint, Prettier, EditorConfig                           |
| Testing         | Vitest + Supertest                                       |

## Getting started

```bash
nvm use                                 # Node version from .nvmrc
npm install
cp .env.example .env.development        # fill in your DEV values
npm run dev                             # http://localhost:4000, restarts on file changes
```

Check it is running:

```bash
curl http://localhost:4000/api/health
```

## Environments

There are two runtime environments, **development** and **production**. Tests run with `test`.
`NODE_ENV` decides which env file is loaded:

| Environment | `NODE_ENV`    | Env file           | Started by                         |
| ----------- | ------------- | ------------------ | ---------------------------------- |
| Development | `development` | `.env.development` | `npm run dev`, `npm run start:dev` |
| Production  | `production`  | `.env.production`  | `npm start`                        |
| Test        | `test`        | `.env.test` (opt.) | `npm test`                         |

- `.env.example` is the template and the only env file committed to git. Add every new variable there.
- Variables already set in the process environment (for example by AWS, Docker or CI) override the file.
- All variables are validated at startup in [src/config/env.js](src/config/env.js). If anything is missing or invalid, the app stops with a clear message and does not start half-configured.
- Production also requires `CORS_ORIGINS` and `FIREBASE_SERVICE_ACCOUNT_KEY`.
- Application code reads settings from the frozen `config` object ([src/config/index.js](src/config/index.js)). It never reads `process.env` directly.

| Variable                       | Required | Default                  | Description                                                          |
| ------------------------------ | -------- | ------------------------ | -------------------------------------------------------------------- |
| `PORT`                         | no       | `4000`                   | HTTP port                                                            |
| `API_PREFIX`                   | no       | `/api`                   | Prefix for every API route                                           |
| `TRUST_PROXY`                  | no       | `false`                  | `true` behind a load balancer / reverse proxy                        |
| `CORS_ORIGINS`                 | prod     | none (dev: all)          | Comma-separated allowed origins                                      |
| `LOG_LEVEL`                    | no       | dev `debug`, prod `info` | Pino log level                                                       |
| `LOG_FORMAT`                   | no       | `text`                   | `text` (one readable line per entry) or `json` (for log tools)       |
| `LOG_COLORS`                   | no       | `auto`                   | Colored levels in text logs: `auto` (terminal only), `true`, `false` |
| `LOG_TIMEZONE`                 | no       | `Asia/Kolkata`           | Timezone of text-log timestamps                                      |
| `FIREBASE_SERVICE_ACCOUNT_KEY` | prod     | none                     | Service account JSON on one line                                     |
| `FIREBASE_STORAGE_BUCKET`      | no       | none                     | Default Cloud Storage bucket                                         |

Payments (phase 5). Production requires the three `RAZORPAY_*` values, and `EMAIL_DELIVERY` must not be `log`:

| Variable                                  | Required | Default    | Description                                                                                                                                                           |
| ----------------------------------------- | -------- | ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `RAZORPAY_KEY_ID`                         | prod     | none       | Public key id, returned to the apps as `keyId` to open Checkout                                                                                                       |
| `RAZORPAY_KEY_SECRET`                     | prod     | none       | Creates orders and refunds; checks Checkout signatures                                                                                                                |
| `RAZORPAY_WEBHOOK_SECRET`                 | prod     | none       | Secret of the Razorpay webhook (`payment.captured`) pointing to `/api/payment/webhook`                                                                                |
| `BOOKING_HOLD_MINUTES`                    | no       | `30`       | How long an unpaid booking, split group or bot booking holds its slot                                                                                                 |
| `PLATFORM_FEE_RATE`                       | no       | `0.015`    | Platform fee: slot price x rate, once per booking                                                                                                                     |
| `OWNER_COMMISSION_RATE`                   | no       | `0.05`     | Commission stored on each booking (`payout = price - commission`)                                                                                                     |
| `WEB_APP_URL`                             | no       | none       | `splitLink` in split orders and the page a paid Razorpay Payment Link returns to (`<WEB_APP_URL>/split-pay/<groupId>`); split messages carry the Razorpay link itself |
| `EMAIL_DELIVERY`                          | no       | `smtp`     | `smtp`, or `log` (dev/test: emails are logged, not sent). In DEV, an Ethereal test account (`smtp.ethereal.email`) captures emails and the log shows a preview link   |
| `SMTP_HOST`, `SMTP_PORT`                  | smtp     | port `587` | SMTP server for split-payment emails                                                                                                                                  |
| `SMTP_USER`, `SMTP_PASSWORD`, `SMTP_FROM` | smtp     | none       | SMTP login; `SMTP_FROM` defaults to `SMTP_USER`                                                                                                                       |

WhatsApp chatbot and notifications (phase 6). Production requires `HELLOTICK_WEBHOOK_SECRET`, and `WHATSAPP_DELIVERY` must not be `log`:

| Variable                                                                     | Required | Default     | Description                                                                                   |
| ---------------------------------------------------------------------------- | -------- | ----------- | --------------------------------------------------------------------------------------------- |
| `HELLOTICK_WEBHOOK_SECRET`                                                   | prod     | none        | Shared secret HelloTick sends in `x-webhook-secret` to `/api/hellotick/webhook`               |
| `HELLOTICK_WEBHOOK_ACCEPT_QUERY_SECRET`                                      | no       | `true`      | Also accept `?secret=` in the URL (old setup); set to `false` once HelloTick sends the header |
| `WHATSAPP_DELIVERY`                                                          | no       | `hellotick` | `hellotick`, or `log` (dev/test: bot replies and notifications are logged, not sent)          |
| `HELLOTICK_SEND_CUSTOMER_CONFIRMATION` / `HELLOTICK_SEND_OWNER_NOTIFICATION` | no       | `true`      | Turn booking notifications on or off                                                          |
| `HELLOTICK_BOOKING_CUSTOMER_TEMPLATE` / `HELLOTICK_BOOKING_OWNER_TEMPLATE`   | no       | none        | Approved utility templates for booking notifications; empty = plain text                      |
| `HELLOTICK_NOTIFICATION_TEMPLATE_LANG`                                       | no       | `en`        | Language code of those templates                                                              |
| `WHATSAPP_DATA_RETENTION_DAYS`                                               | no       | `30`        | `expireAt` on chat sessions, processed message ids and chat logs (Firestore TTL)              |

## Scripts

| Script                                  | What it does                                                                                                                                                                  |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npm run dev`                           | Starts in development and restarts on change (`node --watch`)                                                                                                                 |
| `npm start`                             | Starts with `NODE_ENV=production`                                                                                                                                             |
| `npm run start:dev`                     | Starts with `NODE_ENV=development`, without watching                                                                                                                          |
| `npm run lint`                          | Runs ESLint (`lint:fix` to auto-fix)                                                                                                                                          |
| `npm run format`                        | Formats with Prettier (`format:check` in CI)                                                                                                                                  |
| `npm test`                              | Runs the unit tests once, offline (`test:watch` to watch)                                                                                                                     |
| `npm run test:integration`              | Runs the integration tests against the DEV Firebase project                                                                                                                   |
| `npm run db:introspect`                 | Read-only schema scan of production Firestore, writes `docs/db-schema.md`                                                                                                     |
| `npm run db:seed:dev`                   | Writes / resets the fake dataset in the DEV Firebase project                                                                                                                  |
| `npm run db:clean:dev`                  | Deletes exactly the fake dataset from DEV (nothing else)                                                                                                                      |
| `npm run dev:token`                     | Real Firebase ID token for a fake DEV user / owner / admin / coach (Postman)                                                                                                  |
| `npm run dev:grant-points`              | DEV only: credits 500 loyalty points (`--points N`) to every DEV user, or to `--uid <uid>`                                                                                    |
| `npm run auth:backfill-owner-claims`    | Sets the `role: "owner"` claim for existing owners (dry run unless `--apply`)                                                                                                 |
| `npm run dev:seed-coaching`             | DEV only: sample coaching sports and three demo coaches in Nagpur                                                                                                             |
| `npm run dev:seed-squad`                | DEV only: three demo Fill My Squad players in Nagpur (Football, Cricket, Badminton), listed for tomorrow (India time); run again to refresh                                   |
| `npm run email:test -- [to]`            | Sends the coach "profile approved" email with sample data, using the SMTP settings in `.env.production` (`--env development` for Ethereal); defaults to `SMTP_USER`           |
| `npm run coaching:purge-id-docs`        | Deletes coach ID files 30 days after approval or rejection (`-- --dry-run` only counts)                                                                                       |
| `npm run payments:jobs`                 | Payments housekeeping, every 5 minutes: expires unpaid payments (after checking the gateway), processes late captures, retries refunds ([docs/payments.md](docs/payments.md)) |
| `npm run turf:jobs`                     | Turf slot bookings, every 5 minutes: expires unpaid holds, completes bookings nobody marked ([docs/turf-slot-bookings.md](docs/turf-slot-bookings.md))                        |
| `npm run coaching:jobs`                 | Coaching housekeeping, every 15 minutes: trial and plan holds, trial reminders, plan ends and renewal reminders (`coaching:trial-jobs` is the old name)                       |
| `npm run v1:new-key -- --name <client>` | Creates a v1 partner API key: prints the key once and the `name:hash` entry for `V1_API_KEYS`                                                                                 |

There is no build step: Node runs the files in `src/` directly.

## Folder structure

```
.
├── src/
│   ├── server.js              # Entry point: starts HTTP server, graceful shutdown, process error hooks
│   ├── app.js                 # Express app factory: middleware order, routers, error handling
│   ├── config/
│   │   ├── env.js             # Loads .env.<NODE_ENV> and validates variables with Zod
│   │   └── index.js           # Frozen `config` object used by the app
│   ├── core/                  # Shared building blocks, no business logic
│   │   ├── db/                # Firestore helpers: date/value normalizers, Zod read fields,
│   │   │                      #   entities (+ raw), transactions, write validation
│   │   ├── errors/            # AppError + NotFound/Validation/Unauthorized/... errors
│   │   ├── http/              # Response helpers (sendSuccess, sendCreated, ...)
│   │   ├── log-format.js      # Text log line formatter
│   │   └── logger.js          # Pino logger
│   ├── infrastructure/        # Clients for external systems
│   │   ├── firebase.js        # Lazy Firebase Admin init: getDb(), getAdminAuth(), getAdminStorage()
│   │   └── collections.js     # Collection names (COLLECTIONS) and collection()
│   ├── middlewares/           # Express middleware
│   │   ├── http-logger.js     # Request logging + x-request-id
│   │   ├── validate.js        # Zod validation for body / query / params
│   │   ├── not-found.js       # 404 for unknown routes
│   │   └── error-handler.js   # Turns every error into the standard error response
│   ├── modules/               # Feature modules, one folder per business domain
│   │   ├── health/            # routes / controller / service
│   │   ├── admins/            # repository (+ model inside)
│   │   ├── bookings/          # booking model, booking dates, repository (bookings live in Turfs.timeSlots)
│   │   ├── cart/              # carts: add to cart / cart details, priced by the server
│   │   ├── coupons/           # Coupons + couponRedemptions, coupon rules
│   │   ├── coaching/          # coaches, coaching sports and cities, ID documents
│   │   ├── loyalty/           # loyalty_points + loyalty_history
│   │   ├── owners/
│   │   ├── payments/          # payments platform (gateways, payments, refunds, webhooks), pricing, discounts
│   │   ├── referrals/
│   │   ├── squad/             # Fill My Squad: squadListings (find a player)
│   │   ├── tournaments/       # Tournaments, teams subcollection, pendingRegistrations, payment purpose
│   │   ├── turfs/
│   │   └── users/             # users + phone number helpers
│   └── routes/
│       └── index.js           # Root API router: registers every module under API_PREFIX
├── docs/
│   └── db-schema.md           # Firestore schema scanned from production (no personal data)
├── scripts/
│   └── introspect-firestore.js # Read-only production schema scan
├── tests/
│   ├── *.test.js              # Unit tests (offline)
│   ├── fixtures/              # Fake Firestore documents shaped like production data
│   └── integration/           # Tests against the DEV Firebase project
├── .env.example               # Env template (committed)
├── eslint.config.mjs
├── jsconfig.json              # Editor support (VS Code import resolution / IntelliSense)
└── vitest.config.js
```

## Architecture and layers

Each feature module follows the same layers. A request flows top to bottom, and each layer only calls the layer directly below it:

```
HTTP request
   │
   ▼
routes        <name>.routes.js      URL + HTTP method -> middleware chain (auth, validate) -> controller
   │
   ▼
controller    <name>.controller.js  Reads the validated request, calls the service, sends the response.
   │                                No business logic, no database access.
   ▼
service       <name>.service.js     Business rules and orchestration (bookings, payments, loyalty, ...).
   │                                Knows nothing about Express (no req / res).
   ▼
repository    <name>.repository.js  Data access only (Firestore queries via getDb()).
   │                                Returns plain objects.
   ▼
Firestore / external APIs (infrastructure/)
```

A module can also have `<name>.schema.js`, which holds the Zod schemas for request body, query and params.

Why this split: each layer can be tested on its own. The business logic doesn't depend on Express or Firestore, and swapping a data source or an HTTP detail touches one file.

### Authentication

The Android app, the web app and Postman all authenticate the same way: with a **Firebase ID token** in `Authorization: Bearer <token>`. The login method doesn't matter. Firebase phone auth, WhatsApp OTP (the API returns a custom token and the app calls `signInWithCustomToken`) and email/password all end in a Firebase ID token. The Firebase SDKs renew it every hour.

| Middleware ([src/middlewares/](src/middlewares/)) | Use on                                                    | Checks                                                                                                                                                    |
| ------------------------------------------------- | --------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `optionalAuth()`                                  | Public routes that behave differently for logged-in users | Sets `req.auth` or `null`; invalid, revoked and deactivated-account tokens are treated as anonymous                                                       |
| `requireAuth()`                                   | A user's own data                                         | Valid ID token, otherwise 401. Revoked sessions are rejected (401); a disabled (deactivated) account answers 401 `ACCOUNT_DEACTIVATED`                    |
| `requireRole('owner')`                            | Owner routes                                              | Custom claim `role: "owner"` (admins also pass), or an `owners/{uid}` document while the claim is being rolled out; otherwise 403                         |
| `requireRole('coach')`                            | Coach routes                                              | Custom claim `role: "coach"` (admins also pass), otherwise 403. Revoked sessions are rejected                                                             |
| `requireAdmin()`                                  | Admin routes                                              | Custom claim `admin: true`, otherwise 403. Revoked sessions are rejected                                                                                  |
| `appCheck()`                                      | Every route called by our apps                            | `X-Firebase-AppCheck` token (Play Integrity / reCAPTCHA). `APP_CHECK_MODE`: `off`, `monitor` (log only, the default until both apps send it) or `enforce` |
| `verifyWebhookSignature()`                        | Webhooks from other servers                               | Hex HMAC-SHA256 of the raw body, compared in constant time                                                                                                |
| `ipRateLimit()`                                   | Login codes and payments                                  | Requests per IP per window, then 429 with `retryAfterSeconds`. In-memory: per instance                                                                    |

`req.auth` is `{ uid, email, emailVerified, phoneNumber, role: 'user' | 'owner' | 'coach' | 'admin', isAdmin, ownerClaimMissing, claims }`.

**Revocation is checked on every guard** (`verifyIdToken(token, true)`, one Firebase lookup per request). A token of a disabled account answers `401 { error: { code: "ACCOUNT_DEACTIVATED" } }` at once, even one issued before it was disabled; a token issued before `revokeRefreshTokens()` answers 401 "Your session has ended". Token refresh happens at Firebase, which refuses disabled accounts and revoked refresh tokens. A route can opt out with `requireAuth({ checkRevoked: false })`.

**Bearer tokens only.** The API has no session cookies or session endpoints. The old Next.js `auth/session`, `auth/owner-session/*` and `auth/admin-session/*` routes are not migrated. The web app sends `Authorization: Bearer` to this API and reads the role from `getIdTokenResult().claims` instead of the `*-session/check` routes.

#### Login endpoints (`/api/auth`)

| Endpoint                                                                                   | Auth                       | Purpose                                                                                                                          |
| ------------------------------------------------------------------------------------------ | -------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `POST /api/auth/whatsapp/send-otp` `{ phone }`                                             | Public, 10 per IP / 15 min | Sends a 6-digit code on WhatsApp (5 min validity, 60 s resend cooldown, 5 sends per number per hour)                             |
| `POST /api/auth/whatsapp/verify-otp` `{ phone, code, name? }`                              | Public, 30 per IP / 15 min | Checks the code and returns `{ success, customToken, isNewUser }`. The app calls `signInWithCustomToken(customToken)`            |
| `GET /api/auth/me`                                                                         | Bearer                     | `{ uid, role, isAdmin, email, phoneNumber, profile, needsProfile, claimsRefreshRequired }`                                       |
| `POST /api/auth/profile` `{ name, email?, gender?, dob?, area?, city?, state?, pincode? }` | Bearer                     | Creates the player profile (+ 25 welcome points) after a first Firebase SMS login. Calling it again returns the existing profile |

The WhatsApp OTP rules follow `whatsapp-otp-login-use-cases.md` (cases S1–S7, V1–V14). Codes are stored only as an HMAC hash in `whatsappOtps`, in the same format as the old Next.js route, so both can run during the migration. With `OTP_DELIVERY=log` (local DEV only, refused in production) the code is written to the server log instead of being sent.

#### Account deletion (`/api/account`, `/api/admin/accounts`)

A player or coach asks for their account to be deleted; an admin processes or rejects the request (`accountDeletionRequests/{id}`: `pending` -> `processed` | `rejected` | `cancelled`). Processing **deactivates** the account, it doesn't delete data: the Firebase account is disabled and its sessions revoked (no login by email, SMS or WhatsApp OTP, no token refresh, every guard answers 401 `ACCOUNT_DEACTIVATED`), `users/{uid}` gets `accountStatus: "deactivated"`, `deactivatedAt`, `deactivatedBy`, `deletionRequestId`, push devices are removed and a coach profile is suspended. Bookings, trials, payments, refunds and ledger entries stay for the records. The Firebase account is locked first, so a failure later leaves the account safe and processing again finishes it.

| Endpoint                                                                    | Auth            | Purpose                                                                                                                         |
| --------------------------------------------------------------------------- | --------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `POST /api/account/deletion-request` `{ reason? }`                          | Player or coach | `201 { request }`; `200` with the same request while one is pending. Owners and admins 403                                      |
| `GET /api/account/deletion-request`                                         | Bearer          | `{ request }` (latest, any status, or `null`); `adminNote` shown for a rejected one                                             |
| `POST /api/account/deletion-request/cancel`                                 | Bearer          | Withdraws the pending request (409 when none)                                                                                   |
| `GET /api/admin/accounts/deletion-requests?status=`                         | Admin           | `{ requests }`, `meta.count`; `status`: `pending`, `processed`, `rejected`, `cancelled`                                         |
| `GET /api/admin/accounts/deletion-requests/:requestId`                      | Admin           | One request, with the profile's `accountStatus`                                                                                 |
| `POST /api/admin/accounts/deletion-requests/:requestId/process` `{ note? }` | Admin           | Deactivates the account. `{ request, alreadyProcessed, cleanup: { devicesRemoved, coachSuspended } }`; repeating it is harmless |
| `POST /api/admin/accounts/deletion-requests/:requestId/reject` `{ note }`   | Admin           | Keeps the account; the user sees `note`                                                                                         |
| `POST /api/admin/accounts/:uid/reactivate` `{ note? }`                      | Admin           | Undoes a deactivation (Firebase account enabled, profile active). A suspended coach stays suspended until reinstated            |

**Coach role.** Coaches get the custom claim `role: "coach"` when they are approved (see [Coaching](#coaching-coaches-and-listing-chunk-1)). `GET /api/auth/me` returns `role: "coach"` with the coach profile. Like owners and admins, coaches log in with email only: WhatsApp login answers "Coach accounts must log in with email."

**Owner role.** Owners get the custom claim `role: "owner"`. Owners created before this exist only as `owners/{uid}` documents. They still pass owner checks, and `GET /api/auth/me` sets their claim (`claimsRefreshRequired: true` tells the app to call `getIdToken(true)`). `npm run auth:backfill-owner-claims` does it in bulk. It's a dry run by default; `-- --apply` writes the claims, and production additionally needs `--allow-production` and explicit approval.

### Database layer

Firestore is reached **only** through repositories (`src/modules/<domain>/<name>.repository.js`). Services and controllers never call `getDb()`. The data model is described in [docs/db-structure.md](docs/db-structure.md) (diagrams) and [docs/db-schema.md](docs/db-schema.md) (every field).

| Repository                       | Collection(s)                       | Main methods                                                                                |
| -------------------------------- | ----------------------------------- | ------------------------------------------------------------------------------------------- |
| `turfsRepository`                | `Turfs`                             | `findById`, `list({ activeOnly })`, `listByOwner`, `findActiveByApiKey`, `create`, `update` |
| `bookingsRepository`             | `Turfs.timeSlots[]` (embedded)      | `listByTurf`, `listByTurfAndDate`, `findBlockingBooking`, `listByUser`, `append`, `replace` |
| `usersRepository`                | `users`                             | `findById`, `list`, `findByReferralCode`, `findByPhone`, `create`, `update`                 |
| `ownersRepository`               | `owners`                            | `findById`, `list`, `findByEmail`, `create`, `update`                                       |
| `adminsRepository`               | `admins`                            | `findById`, `list`                                                                          |
| `loyaltyRepository`              | `loyalty_points`, `loyalty_history` | `getBalance`, `setBalance`, `incrementBalance`, `addHistory`, `listHistory`                 |
| `referralsRepository`            | `referrals`                         | `listByReferrer`, `findByReferee`, `create`                                                 |
| `tournamentsRepository`          | `Tournaments`, `…/teams`            | `list`, `findById`, `create`, `incrementRegisteredTeams`, `listTeams`, `addTeam`            |
| `pendingRegistrationsRepository` | `pendingRegistrations`              | `findById`, `create`, `update`, `delete`                                                    |
| `bannersRepository`              | `banners`                           | `findById`, `listActive`, `create`                                                          |
| `squadRepository`                | `squadListings`                     | `findById`, `listActive`, `listByUser`, `listPickedBy`, `create`, `update`                  |

The WhatsApp collections get their repositories when the HelloTick module is migrated.

Rules:

- **Reads accept every stored shape.** Read schemas use the converters in `core/db/fields.js` and never reject a document. Each field comes back as one clean type or `null`:
  - dates become `Date`, whether stored as a Timestamp, ISO string or epoch number
  - `"600"` becomes `600`
  - `Confirmed` becomes `confirmed`
  - `commision` is read as `commission`
  - phone numbers stored in `mobile`, `phone` or `phoneNumber` are all read as `phone`
- **Entities keep the raw document.** Repositories return `{ id, ...normalizedFields }`, with the stored data available as `entity.raw`. It isn't enumerable, so it never ends up in a response by accident. Use `toLegacyJson(entity)` when an endpoint must return the exact old response shape.
- **Writes are strict.** Every create or update is checked against a Zod write schema (`validateWrite`) before it reaches Firestore. Unexpected fields are rejected, for example `password` on owners or `timeSlots` through a turf update. A rejected write throws `InvalidWriteError` (HTTP 500), because it means a bug in our code.
- **Writes keep the production format,** so the web app can keep working on the same database. For example, bookings keep `monthSlot: "23 May"`, pending orders keep an ISO string in `createdAt`, and timestamps use `serverTimestamp()`.
- **Transactions:** every method accepts `{ tx }`. Wrap several calls in `runTransaction(async (tx) => { ... })` from `core/db/transaction.js`, and do all reads before the first write.
- **Bookings:** only `bookingsRepository` knows that bookings live inside turf documents. It matches dates the way the old code does: on `monthSlot` (day and short month, in UTC). The statuses that block a slot are `confirmed`, `pending`, `blocked` and `booked_offline`.
- **No composite indexes needed:** loyalty history is sorted in memory instead of with `where` plus `orderBy`.

### Adding a new module

Example: `turfs`.

1. Create `src/modules/turfs/` with:

   ```js
   // turfs.schema.js
   import { z } from 'zod';
   export const turfIdParams = z.object({ turfId: z.string().min(1) });

   // turfs.repository.js
   import { getDb } from '#src/infrastructure/firebase.js';
   export const turfsRepository = {
     async findById(id) {
       const snap = await getDb().collection('turfs').doc(id).get();
       return snap.exists ? { id: snap.id, ...snap.data() } : null;
     },
   };

   // turfs.service.js
   import { NotFoundError } from '#src/core/errors/index.js';
   import { turfsRepository } from './turfs.repository.js';
   export const turfsService = {
     async getTurf(id) {
       const turf = await turfsRepository.findById(id);
       if (!turf) throw new NotFoundError('Turf not found');
       return turf;
     },
   };

   // turfs.controller.js
   import { sendSuccess } from '#src/core/http/api-response.js';
   import { turfsService } from './turfs.service.js';
   export const turfsController = {
     async getTurf(req, res) {
       sendSuccess(res, await turfsService.getTurf(req.params.turfId));
     },
   };

   // turfs.routes.js
   import { Router } from 'express';
   import { validate } from '#src/middlewares/validate.js';
   import { turfsController } from './turfs.controller.js';
   import { turfIdParams } from './turfs.schema.js';
   export const turfRoutes = Router();
   turfRoutes.get('/:turfId', validate({ params: turfIdParams }), turfsController.getTurf);
   ```

2. Register it in [src/routes/index.js](src/routes/index.js): `apiRouter.use('/turfs', turfRoutes);`
3. Add tests in `tests/`.

## Coding standards

- **Modules:** ES Modules only (`import` / `export`), with no `require`. Relative imports must include the `.js` extension, as Node requires.
- **Imports:** use the `#src/...` alias (Node [subpath imports](https://nodejs.org/api/packages.html#subpath-imports), defined in `package.json`) for anything outside the current module, e.g. `import { config } from '#src/config/index.js'`. Use relative imports (`./turfs.service.js`) inside a module.
- **Naming:**
  - Files use `kebab-case` with a layer suffix (`turf-booking.service.js`).
  - Classes use `PascalCase`.
  - Variables and functions use `camelCase`.
  - Constants use `UPPER_SNAKE_CASE`.
- **Style:** `const` by default, `let` only when reassigned, never `var`. Use `===` only, and `async/await` instead of `.then()` chains.
- **Documentation:** add JSDoc (`/** @param ... */`) to exported functions so VS Code can show parameter hints.
- **Validation:** validate every external input with Zod through the `validate()` middleware. Never trust `req.body` without it.
- **Errors:** throw `AppError` subclasses (`NotFoundError`, `ValidationError`, ...) from services. Don't build error responses by hand. Express 5 forwards async errors to the global error handler, so no `try/catch` or `asyncHandler` is needed in controllers.
- **Responses:** use the helpers in [src/core/http/api-response.js](src/core/http/api-response.js). Standard formats:

  ```jsonc
  // success
  { "success": true, "data": { ... }, "meta": { ... } }
  // error
  { "success": false, "error": { "code": "NOT_FOUND", "message": "...", "details": { ... }, "requestId": "..." } }
  ```

  In production, 5xx responses never include internal error messages.

- **Logging:**
  - Use `req.log` inside requests (it carries the request id) and `logger` elsewhere. `console.*` is a lint error.
  - Secrets (auth headers, cookies, passwords, OTPs, tokens) are redacted.
- **Config:** read from `config`, never from `process.env`.
- **Formatting:** Prettier (single quotes, semicolons, 100 columns) and LF line endings. Run `npm run lint && npm run format:check && npm test` before pushing.

## Logging

Logs go to stdout, one readable line per entry ([src/core/logger.js](src/core/logger.js),
[src/core/log-format.js](src/core/log-format.js)). Objects are never dumped: nested fields are
printed as dotted `key=value` pairs, multi-line values as an indented block, error stacks on the
lines below.

```text
2026-11-28 13:38:25.940 +05:30  INFO  Server started port=4000 env=development
2026-11-28 13:38:26.651 +05:30  INFO  [91da94c9-…] GET /api/turfs/browse 200 624ms
2026-11-28 13:38:26.685 +05:30  WARN  [dc79db14-…] GET /api/loyalty/points 401 9ms error=UNAUTHORIZED reason="Invalid or expired token"
2026-11-28 13:38:15.686 +05:30  WARN  Payment refunded paymentId=pay_123 refundId=rfnd_1 reason="slot no longer available"
2026-11-28 13:38:41.249 +05:30  ERROR [4fd892f1-…] GET /boom 500 4ms
    Error: Firestore unavailable
        at …
```

- **Timestamp** in `LOG_TIMEZONE` with its UTC offset; **level**; **request id** in brackets (the same
  id is returned in the `x-request-id` header and in error responses as `requestId`).
- **One line per request**: method, path (no query string), status, duration, `uid` when logged
  in; 4xx add `error` and `reason`, 5xx add the error and its stack. Headers and bodies are never
  logged; tokens, passwords, OTPs and signatures are redacted; phone numbers are masked by the code
  that logs them.
- `LOG_FORMAT=json` writes one JSON object per line instead, for platforms that parse JSON.

| Level   | Use for                                                                    |
| ------- | -------------------------------------------------------------------------- |
| `fatal` | The process cannot continue (startup failure, crash)                       |
| `error` | A request or job failed and needs attention (5xx, failed automatic refund) |
| `warn`  | Something unexpected but handled (4xx, fallbacks, missing optional config) |
| `info`  | Normal milestones (server started, request completed, payment confirmed)   |
| `debug` | Details for local troubleshooting                                          |
| `trace` | Very verbose diagnostics                                                   |

`LOG_LEVEL` sets the minimum level written (default: `debug` in development, `info` in
production, `silent` in tests). In code: `req.log.info({ paymentId }, 'Payment confirmed')`: data in
the first argument, a short constant sentence as the message.

## Testing

| Type        | Command                    | Talks to             | Location                      |
| ----------- | -------------------------- | -------------------- | ----------------------------- |
| Unit        | `npm test`                 | Nothing (offline)    | `tests/*.test.js`             |
| Integration | `npm run test:integration` | DEV Firebase project | `tests/integration/*.test.js` |

### Integration test setup (one time)

1. Save the **DEV** project's service account file as `secrets/firebase-dev.json`. The `secrets/` folder is git-ignored.
2. In `.env.test`, set `TEST_FIREBASE_PROJECT_ID` to the DEV project id.
3. Run `npm run test:integration`.

`.env.development` uses the same DEV key, so `npm run dev` also runs against `turfbuddie-dev`.

### Testing with Postman

1. Import `postman/TurfBuddie-Backend.postman_collection.json` and `postman/TurfBuddie-DEV.postman_environment.json`, then select the **TurfBuddie DEV (local)** environment.
2. Run `npm run db:seed:dev` once so the fake DEV data exists. The environment's `turfId` and `tournamentId` point at it.
3. Start the API: `npm run dev`.
4. Get real Firebase ID tokens for the fake users. Each is valid for 1 hour:

   ```bash
   npm run dev:token                  # -> idToken     (user)
   npm run dev:token -- --as owner    # -> ownerToken  (claim role: owner)
   npm run dev:token -- --as admin    # -> adminToken  (claim admin: true)
   npm run dev:token -- --as coach    # -> coachToken  (claim role: coach; run npm run dev:seed-coaching first)
   npm run dev:token -- --uid <uid>   # any DEV user
   ```

   Paste each token into the matching environment variable. The command needs `FIREBASE_WEB_API_KEY` (the DEV project's public Web API key) in `.env.test`. It only runs against the DEV project.

5. For **Webhooks → Block a slot**, set `webhookSecret` to `WEBHOOK_SECRET` from `.env.development`. The request's pre-request script signs the body.

The collection sends `Bearer {{idToken}}` by default. Public requests use "No Auth", and admin requests use `{{adminToken}}`. When `APP_CHECK_MODE=enforce`, register an App Check **debug token** in the Firebase Console and put it in `appCheckToken`. Every new endpoint gets a Postman request in the same change.

### DEV data

DEV uses **the same collection names as production** (`Turfs`, `users`, `owners`, `loyalty_points`, ...). [tests/fixtures/firestore-fixtures.js](tests/fixtures/firestore-fixtures.js) builds fake documents in every shape found in production, legacy variants included (`commision`, ISO-string dates, `Confirmed`, `phoneNumber`, `turfID`, ...).

- `npm run db:seed:dev` writes the fake dataset into DEV. It uses fixed IDs, so running it again resets the same documents instead of adding duplicates. Integration tests reseed it on every run.
- The fake data **stays in DEV** so it can be inspected in the Firebase Console and used when running the app locally.
- `npm run db:clean:dev` removes exactly those fake documents.

### How writes to Firebase are protected

- **Project check:** tests and the seed script stop before any write unless the service account's project equals `TEST_FIREBASE_PROJECT_ID`. Production (`turf-buddies`) is always refused, whatever the env says.
- **Fake IDs only:** every fake document ID starts with `test` or `order_TEST`, so it can't collide with real data. Cleanup deletes only those exact documents, never a whole collection. Temporary documents created by a test (`Turfs/testScratch_*`) are deleted when that test ends.
- Repositories get collection references through `collection()` / `COLLECTIONS` in [src/infrastructure/collections.js](src/infrastructure/collections.js), never string literals.

Production Firestore is **read-only** for this project. Never point tests or `.env.development` at it.

## Contributing, CI and security

Two long-lived branches: `develop` (integration) and `main` (production, protected). Work happens on short-lived branches (`feature/…`, `bugfix/…`, `chore/…`) that are squash-merged into `develop` with a Conventional Commit title; a release is a PR from `develop` to `main` plus a `vX.Y.Z` tag; urgent fixes use `hotfix/…` into `main`, then `main` is merged back into `develop`. Every PR runs lint, unit tests (Node 22 and 24), Semgrep (SAST), Trivy and `npm audit` (dependencies and licenses) and Gitleaks (secrets). HIGH and CRITICAL findings and any leaked secret block the merge. After a merge into `develop` the same checks run again and, when they pass, it deploys to the **dev** environment; **prod** is deployed by pushing a version tag `vX.Y.Z` on `main` (after the same checks), on AWS Lightsail ([docs/deploy-aws.md](docs/deploy-aws.md)).

| Document                                                             | Covers                                                            |
| -------------------------------------------------------------------- | ----------------------------------------------------------------- |
| [docs/BRANCHING_STRATEGY.md](docs/BRANCHING_STRATEGY.md)             | Branches, naming, commit messages, versioning, releases, hotfixes |
| [docs/PULL_REQUEST_GUIDELINES.md](docs/PULL_REQUEST_GUIDELINES.md)   | Opening, checking, reviewing and merging PRs                      |
| [docs/CI_CD_WORKFLOW.md](docs/CI_CD_WORKFLOW.md)                     | Workflows, where results appear, repository settings, onboarding  |
| [docs/deploy-aws.md](docs/deploy-aws.md)                             | AWS Lightsail setup, settings, deploys, rollback, costs           |
| [docs/SECURITY_POLICY.md](docs/SECURITY_POLICY.md)                   | Least privilege, secrets, logging, supply chain, licenses         |
| [docs/VULNERABILITY_MANAGEMENT.md](docs/VULNERABILITY_MANAGEMENT.md) | Severities, deadlines, exceptions, leaked-secret runbook          |

Report vulnerabilities privately: [.github/SECURITY.md](.github/SECURITY.md).

## Built-in behaviour

- `GET /health` is a liveness check for load balancers. `GET /api/health` returns the same response under the API prefix.
- Every response has an `x-request-id` header. An incoming `x-request-id` is reused, which helps trace a request across services.
- `req.rawBody` holds the raw JSON body bytes, for webhook signature checks (Razorpay, HelloTick).
- On `SIGTERM` / `SIGINT` the server stops taking new connections and finishes in-flight requests (10 s timeout).
- Firebase Admin is initialised the first time it's used, so the server and tests can start without credentials in development.

## Migration plan (Next.js `app/api` → this service)

The API routes will be moved into these modules, keeping the same URL paths and request/response contracts so existing API clients keep working.

| Module                   | Next.js routes                                                                                              | Status                                                          |
| ------------------------ | ----------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| `health`                 | (new)                                                                                                       | Done                                                            |
| `auth`                   | `auth/whatsapp/send-otp`, `auth/whatsapp/verify-otp`, new `auth/me`, `auth/profile`                         | Done (phase 2)                                                  |
| `auth` (sessions)        | `auth/session`, `auth/admin-session/*`, `auth/owner-session/*`, `auth/debug-login`                          | Not migrated: Bearer tokens only, no sessions                   |
| `admin`                  | `admin/owners` (GET, POST), `admin/users`, `admin/users/[uid]/bookings`, `admin/users/[uid]/reset-password` | Done (phase 3)                                                  |
| `admin` (debug)          | `admin/debug`, `admin/debug-bookings`                                                                       | Not migrated: debug only                                        |
| `turfs`                  | `GET turfs`, `turfs/browse`, `turfs/popular`, `GET turfs/[turfId]`, `turfs/[turfId]/bookings`               | Done (phase 1)                                                  |
| `turfs` (writes)         | `POST turfs`, `PUT turfs/[turfId]` (multipart + image upload)                                               | Done (phase 3)                                                  |
| `venues` (v1)            | `v1/venues`, `v1/venues/[venueId]/slots`, `v1/venues/[venueId]/book`                                        | Done (phase 4)                                                  |
| `owners`                 | `owners`                                                                                                    | Done (phase 1)                                                  |
| `owner` (v1)             | `v1/owner/verify-email`, `dashboard`, `report`, `slots`, `slot/toggle`                                      | Done (phase 4)                                                  |
| `player` (v1)            | `v1/player/bookings`                                                                                        | Done (phase 4)                                                  |
| `payments`               | `payment/webhook` (create-order / verify retired: use `/api/orders`)                                        | Done (phase 5)                                                  |
| `split-payment`          | Retired: group bookings use `POST /api/orders/group`                                                        | Removed                                                         |
| `tournaments`            | `GET` + `POST tournaments`, `tournaments/[id]/teams`                                                        | Done (phase 1)                                                  |
| `tournaments` (payments) | `tournaments/[id]/register-team`; completed by the webhook, status `GET /api/payments/:id`                  | Done (phase 5)                                                  |
| `loyalty`                | `loyalty/add`, `loyalty/history`, `loyalty/points`, `loyalty/redeem`                                        | Done (phase 3)                                                  |
| `referrals`              | `referrals` (GET, POST)                                                                                     | Done (phase 3)                                                  |
| `coupons`                | `coupons/validate`                                                                                          | Replaced by `PATCH /api/cart` `{ couponCode }` (see Cart below) |
| `cart`                   | (new) `GET`, `POST`, `PATCH`, `DELETE /api/cart`                                                            | Done                                                            |
| `landing`                | `landing`                                                                                                   | Not migrated: no caller                                         |
| `hellotick`              | `hellotick/webhook` (GET, POST); `hellotick/[...path]` and `hellotick/send-test` not migrated (no caller)   | Done (phase 6)                                                  |
| `webhooks`               | `webhook/bookings`, `webhook/block-slot`                                                                    | Done (phase 1)                                                  |

### Payments (phase 5)

All prices are calculated by the server with the web app's formula
([src/modules/payments/pricing.js](src/modules/payments/pricing.js)):
`total = slot price x slots - floor(points / 2) (when redeeming, capped at the base price) + slot price x PLATFORM_FEE_RATE`.

| Flow           | Step 1 (creates the Razorpay order)                                                           | Step 2 (after Checkout closes)                                                                       |
| -------------- | --------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Turf booking   | `POST /api/orders` (FULL, or SPLIT / `POST /orders/group`)                                    | poll `GET /api/orders/:orderId` until the status is final ([docs/orders-api.md](docs/orders-api.md)) |
| Tournament     | `POST /api/tournaments/:id/register-team`                                                     | poll `GET /api/payments/:paymentId` until the status is final                                        |
| Coaching trial | `POST /api/coaches/:coachId/trials` (paid trials)                                             | poll `GET /api/payments/:paymentId` until the status is final                                        |
| Coaching plan  | `POST /api/coaches/:coachId/plans/:planId/enroll`, `POST /api/coaching/enrollments/:id/renew` | poll `GET /api/payments/:paymentId` until the status is final                                        |

- Every payment is completed **only by the server**: the Razorpay webhook
  `POST /api/payments/webhooks/razorpay` (same handler as `POST /api/payment/webhook`), or, when
  the webhook is late, the status read asking Razorpay. There is no verify call. How the
  payments platform works: [docs/payments.md](docs/payments.md); turf orders:
  [docs/orders-api.md](docs/orders-api.md).
- Closing Razorpay Checkout without paying: the app calls cancel (`POST /api/orders/:id/cancel`,
  `POST /api/payments/:id/cancel`), which asks Razorpay first and frees the held slot or place
  at once. A double tap or retry of the same checkout returns the same order.
- A payment that cannot become a booking or registration (slot taken, order expired, tournament
  full) is **refunded automatically**.
- The old checkout (`/api/payment/create-order`, `verify`, `cancel`, `status`),
  `/api/split-payment` and the per-feature verify endpoints (turf orders, tournaments, trials, plans) were
  retired; a late payment for one of their orders is refunded in full.
- Booking points (25 per slot) are credited, and redeemed points deducted, when the payment is
  confirmed, in the same transaction.

### Cart, coupons and loyalty discounts

The checkout screen (slot selection, coupon, "use loyalty points", Pay / Split 'n Pay) is backed
by a server-side cart. The server prices everything; `pricePerSlot`, `subtotal` and totals sent
by the app are only compared (a changed price shows up in `notices`), never used.

| Endpoint           | Body / response                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /api/cart`   | Add to cart (replaces the current cart): `{ turfId, sport?, format?, bookingDate \| date \| monthSlot + daySlot, timeSlots, slotCount?, couponCode?, pointsToUse? \| redeemPoints? }`. `409` with `details.unavailableSlots` when a slot is taken or held.                                                                                                                                                                                |
| `GET /api/cart`    | `{ cart }` priced now, `{ cart: null }` when empty, `{ cart: null, expired: true }` after `BOOKING_HOLD_MINUTES` without changes. Problems that appeared later (coupon expired, fewer points) are reported in `notices`, `coupon.message` and `canCheckout`. After checkout started, the cart stays while the slots are held and `pendingOrder` shows that order (hold timer; split: who has paid); the player's own hold is not "taken". |
| `PATCH /api/cart`  | Apply / change / remove the coupon (`couponCode`, `null` removes) and choose points: `pointsToUse` (exact) or `redeemPoints` (`true` = as many as allowed, `false` = none). A bad coupon or too many points is a `400` with the reason.                                                                                                                                                                                                   |
| `DELETE /api/cart` | `204`                                                                                                                                                                                                                                                                                                                                                                                                                                     |

All four need a Bearer token and use the standard response format (`{ success, data }`). The cart
returns `pricing { subtotal, couponDiscount, loyaltyDiscount, totalDiscount, platformFee, total }`,
`loyalty { balance, available, used, maxUsablePoints, pointsPerRupee }`, `coupon`, `availability`
and `checkout.body`, the selection `POST /api/orders` charges for.

**Price order** ([pricing.js](src/modules/payments/pricing.js)): subtotal (slot price x slots) →
coupon (on the subtotal) → loyalty points, **2 points = ₹1**, capped at what is left → platform
fee (`PLATFORM_FEE_RATE` x one slot price) → total. Discounts never go below ₹0 and never touch the
fee. There is no GST. Owner commission stays `OWNER_COMMISSION_RATE` x the paid price per slot.

**When things are deducted** ([discounts.js](src/modules/payments/discounts.js)):

| Step                                       | Points                                                        | Coupon                                      |
| ------------------------------------------ | ------------------------------------------------------------- | ------------------------------------------- |
| Cart (add / change / read)                 | Nothing                                                       | Nothing                                     |
| Checkout (`POST /api/orders`)              | Reserved (`loyalty_points.holds`), expires with the slot hold | Use reserved (`Coupons.holds`), same expiry |
| Payment confirmed (webhook or status read) | Deducted                                                      | Counted (`usedCount` + `couponRedemptions`) |
| Split 'n Pay                               | Organizer's points deducted when the **last** member pays     | Counted when the last member pays           |
| Refund, cancelled or expired split         | Reservation released at once                                  | Reservation released at once                |
| Checkout abandoned                         | Reservation stops counting after `BOOKING_HOLD_MINUTES`       | Same                                        |

Reserved points are not "available" (`GET /api/loyalty/points` now also returns `available`), so the
same points cannot discount two open checkouts, and a coupon's last use cannot be taken twice.
The cart never holds slots: the 30-minute slot hold starts at checkout, in the same transaction
that checks availability.

**Coupons** live in `Coupons/{CODE}` (document id = upper-case code). Create them in the Firebase
Console for now (there is no admin API yet):

```json
{
  "code": "WELCOME100",
  "description": "₹100 off your first booking",
  "type": "flat",
  "value": 100,
  "active": true,
  "validUntil": "2027-01-31T23:59:59+05:30",
  "minOrderAmount": 500,
  "usageLimit": 1000,
  "perUserLimit": 1,
  "turfIds": [],
  "usedCount": 0
}
```

`type` is `flat` (rupees) or `percent` (with optional `maxDiscount`). `perUserLimit` defaults to 1;
`0` means unlimited. `usageLimit` missing or `0` means unlimited. `turfIds` empty means every turf.

### Orders API (FULL / SPLIT payments)

`POST /api/orders` turns the player's cart into an order and holds the slots for `BOOKING_HOLD_MINUTES`.
`FULL` creates one auto-capture Razorpay order. `SPLIT` creates an auto-capture Razorpay order for the organizer (captured as soon as they pay); teammates paying by Checkout get manual-capture orders that the server captures once every share is paid. A split that does not complete in time refunds every captured share.
Points and the coupon are only reserved until the order is confirmed.
`DELETE /api/orders/:id` checks each payment's status before it refunds anything.
A background sweep (`ORDER_SWEEP_INTERVAL_SECONDS`) expires unpaid orders, and reads of orders, the cart and booked slots also expire them when due.
Razorpay events go to the existing `POST /api/payment/webhook`. Subscribe to `payment.authorized`, `payment.captured`, `payment.failed`, `refund.processed` and `refund.failed`.
For endpoints, the state machine and the Postman / webhook testing guide, see [docs/orders-api.md](docs/orders-api.md).
Split invites, confirmations and cancellations are sent by WhatsApp (HelloTick) and email, and each channel and event can be switched on or off.
See [docs/notifications.md](docs/notifications.md).

**Group bookings** (`POST /api/orders/group`) give every member their own Razorpay Payment Link by WhatsApp and email.
They are all or nothing: the slot is booked only if everyone pays within `BOOKING_HOLD_MINUTES`.
Otherwise the group is cancelled, the slot is released immediately, and every captured payment is refunded automatically.
Refunds are tracked from initiated to processed or failed, with retries, reconciliation and an admin list.
Also subscribe the webhook to `payment_link.paid`.
See [docs/group-bookings.md](docs/group-bookings.md).

### Turf slot bookings (Partner App)

Turf owners publish slots (court, days, time, capacity, price; 0 = free) under `/api/partners/me/...`; customers see `GET /api/turfs/:turfId/availability?date=` and book with `POST /api/turfs/:turfId/bookings`.
Free slots are confirmed at once. Paid slots are held for `BOOKING_HOLD_MINUTES` and paid through the payments platform (Razorpay, auto-capture): only the webhook or the server asking Razorpay confirms them, and a payment that arrives too late is refunded in full automatically.
Every change to a turf's slots or slot bookings runs in one transaction on `turfBookingLocks/{turfId}`.
Active slot bookings are mirrored into `Turfs.timeSlots`, so the cart, WhatsApp bot and v1 API never double-book them, and older bookings there take places in slots.
The owner can cancel a slot date or one booking (paid bookings refunded in full) and mark bookings completed or no-show; unpaid holds are never shown to the owner.
Run `npm run turf:jobs` and `npm run payments:jobs` every 5 minutes.
See [docs/turf-slot-bookings.md](docs/turf-slot-bookings.md) and the Postman collection `postman/TurfBuddie-Partner.postman_collection.json`.

### Turf owner and admin operations (hourly slots)

On the hourly grid customers book (`Turfs.timeSlots`, labels like `"9 AM - 10 AM"`), owners
(`/api/partners/me/...`) and admins (`/api/admin/...`) can see the day schedule (available,
booked, held, disabled), disable and enable hours, create offline bookings (registered or
walk-in, paid or pay at venue), and list bookings with revenue (online and offline). Every write
checks and takes the hours in one transaction on the turf document online orders also write.
Owners also view and edit their own profile (`/me/profile`, photo) and their turfs' details
(`GET` / `PATCH /me/turfs/:turfId`: price, opening hours, amenities, status, cover and gallery
images) without touching bookings. See [docs/turf-operations.md](docs/turf-operations.md).

### Notifications list and account deletion

Every push (any feature, any role: player, owner, coach, admin) is also stored in the
recipient's in-app list: `GET /api/notifications?limit=&cursor=&unread=true&role=` (cursor
pagination, unread count), `PATCH /api/notifications/:id/read`, `POST /api/notifications/read-all`,
`DELETE /api/notifications/:id`. Accounts ask for deletion with `POST /api/account/deletion-request`;
admins decide at `/api/admin/account-deletions`. See
[docs/push-notifications.md](docs/push-notifications.md).

### Home-screen banners

Admins create banners; the apps show the active ones. Each banner has one image and opens
**either** an external URL **or** one active turf, never both.

| Endpoint                  | Auth   | Body / response                                                                                                                                                                                                                                                               |
| ------------------------- | ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /api/admin/banners` | Admin  | `multipart/form-data`: `image` (JPEG, PNG or WebP, at most 5 MB, **1240 x 512 px**, or a larger image with the same 2.42:1 shape up to 3720 px wide, within 1 %) plus **exactly one** of `url` (http/https) or `turfId` (an active turf). `201 { success, data: { banner } }` |
| `GET /api/banners`        | Public | `{ success, data: { banners: [{ id, imageUrl, linkType, url, turfId, turfName, createdAt }] } }`, newest first. `linkType` is `url` or `turf`; the other link field is `null`. Banners whose turf is no longer active are left out                                            |

Images are stored in Firebase Storage under `banners/`; documents in the `banners` collection.
Errors use the standard format: `400 BAD_REQUEST` / `VALIDATION_ERROR` with a precise message
(e.g. "Banner image must be 1240 x 512 px ... This image is 1000 x 512 px."), `404` for an unknown
turf, `401` / `403`.

### Coaching: coaches and listing (chunk 1)

Coaches teach sports at TurfBuddie turfs, other grounds or at the player's home. Chunk 1 covers
coach profiles, how coaches join and are approved, and the public listing. Trial bookings,
plans and payments, schedules and the coach dashboard follow in later chunks.

**How a coach joins** (like turf owners: email login, never WhatsApp or phone):

1. **Self-signup:** the coach fills in `POST /api/coaching/applications` (profile, photo, ID
   document, consent). No login is needed; status `pending`.
2. **Admin review:** an admin checks the ID and approves or rejects. Approval creates the email
   login with the custom claim `role: "coach"` and emails a "set your password" link (Firebase
   reset link; no password is ever emailed).
3. **Added by an admin:** `POST /api/admin/coaches` does both steps at once.
4. The coach logs in with email + password and edits the profile (`PATCH /api/coaches/me`);
   changes are live immediately. Suspended coaches are hidden and signed out.

Statuses: `pending` → `approved` or `rejected`; `approved` ↔ `suspended`. Only approved coaches
are public. A rejected person can apply again with the same email. One login has one role, so
an email that already has a TurfBuddie login (player, owner, admin) cannot become a coach login.

| Endpoint                                                                                                                    | Auth                      | Purpose                                                                                                                                                                                          |
| --------------------------------------------------------------------------------------------------------------------------- | ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET /api/coaching/sports`                                                                                                  | Public                    | Active sports `[{ id, name }]` for the filter chips                                                                                                                                              |
| `GET /api/coaching/cities`                                                                                                  | Public                    | City picker: cities with at least one approved coach, with the areas they work in                                                                                                                |
| `GET /api/coaching/filters`                                                                                                 | Public                    | Values for the `GET /api/coaches` filters: `{ sport, mode, ageGroup, gender }` (`sport` = ids of sports taught by approved coaches). Cities and areas: `GET /api/coaching/cities`                |
| `GET /api/coaches?city=&area=&sport=&mode=&ageGroup=&gender=&q=&limit=&cursor=`                                             | Public                    | Coach cards, `meta: { total, nextCursor }`. Order: featured (by `featuredRank`), then coaches who teach in `area`, then more experience, then name. `q` searches names, sports, areas and venues |
| `GET /api/coaches/:coachId`                                                                                                 | Public                    | Profile: bio, languages, venues, @Home areas, prices. No email, phone or ID details                                                                                                              |
| `POST /api/coaching/applications`                                                                                           | Public, 5 per IP per hour | `multipart/form-data`: `data` (profile JSON, below) + `photo` + `idDocument`. `201 { applicationId, status: 'pending' }`                                                                         |
| `GET /api/coaches/me`, `PATCH /api/coaches/me`, `PUT /api/coaches/me/photo`                                                 | Coach                     | Own profile and status (with the rejection or suspension reason); edit any profile field and the phone; replace the photo                                                                        |
| `GET /api/admin/coaches?status=&city=&q=`, `GET /api/admin/coaches/:id`                                                     | Admin                     | List (newest first; `status=pending` is the review queue) and details                                                                                                                            |
| `POST /api/admin/coaches`                                                                                                   | Admin                     | Add a coach: same `data` plus `featured`, `featuredRank`; `photo` and `idDocument` optional. Approved immediately                                                                                |
| `PATCH /api/admin/coaches/:id`, `PUT .../photo`, `PUT .../id-document`                                                      | Admin                     | Edit any field, feature, replace files. The email can only change before the login exists                                                                                                        |
| `GET /api/admin/coaches/:id/id-document`                                                                                    | Admin                     | `{ url, expiresAt }`: a link to the ID file, valid 10 minutes. Every call is logged in `coachIdDocAccessLogs`                                                                                    |
| `POST /api/admin/coaches/:id/approve`, `/reject` `{ reason }`, `/suspend` `{ reason }`, `/reinstate`, `/send-password-link` | Admin                     | Moderation; the coach is emailed. Approve returns `passwordEmailSent`                                                                                                                            |
| `GET` and `POST /api/admin/coaching/sports`, `PATCH /api/admin/coaching/sports/:id`                                         | Admin                     | Manage sports (`{ name, order }`; `active: false` hides one). The id is the slug of the name, so a sport can't be added twice                                                                    |
| `GET /api/admin/coaching/cities`, `PATCH .../cities/:id` `{ name }`, `POST .../cities/:id/merge` `{ intoCityId }`           | Admin                     | Cities with areas and coach counts per status; rename; merge a duplicate into another city                                                                                                       |

**Profile (`data` JSON):** `name`, `gender` (`male`, `female`, `other`), `sportIds`,
`experienceYears`, `bio`, `languages`, `ageGroups` (`kids` up to 12, `teens` 13–17, `adults`),
`modes` (`venue`, `home`), `city`, `area`, `venues` (`{ type: 'turf', turfId }` for an active
TurfBuddie turf, or `{ type: 'other', name, address?, area }`), `homeWholeCity` or `homeAreas`
(for `home`), and `prices` (`[{ mode, format: 'group' | 'one_to_one', pricePerMonth }]`, at least
one per offered mode). Applications add `email`, `phone`, `idType` (`pan`, `driving_licence`,
`passport`, `voter_id`, `masked_aadhaar`), `idLast4` and `consent: true`. Cards show the lowest
price as `startingPrice`.

**Cities and areas** are created from what coaches type, cleaned up and matched by slug
("nagpur", " Nagpur ", "NAGPUR" are one city, id `nagpur`). Admins rename cities and merge
duplicates; a merged city's slug stays as an alias, so typing it again finds the right city.

**ID documents.** Accepted: PAN, driving licence, passport, voter ID or **masked** Aadhaar (no full
Aadhaar copies). The file is stored privately under `private/coach-id-docs/` with no public link;
only its type, last 4 characters and who verified it are kept long-term. The file is deleted 30
days after approval or rejection by `npm run coaching:purge-id-docs` (run it daily; a scheduled
job once deployed). File types are checked from the content, not the file name: photos
JPEG/PNG/WebP at least 200 x 200 px, ID files JPEG/PNG/WebP/PDF, at most 5 MB each.

> **Storage rules:** clients must have no access to `private/**`. Check the production Storage
> security rules before launch.

DEV sample data: `npm run dev:seed-coaching` adds Cricket, Football, Badminton and approved demo
coaches: three in Nagpur and five in Pune (Kothrud, Baner, Viman Nagar, Hadapsar, Aundh), with weekly hours (Mon–Sat 06:00–09:00 and 17:00–20:00) and trial slots: a weekend group trial (6 places), a weekday evening trial and, for @Home coaches, a Tue/Thu @Home trial; the first coach's trials cost ₹299 (try `GET /api/coaches?city=Nagpur`).

### Coaching: trial booking (chunk 2)

Coaches publish **trial slots** and customers book one trial per coach on a slot and date. A free
trial is confirmed at once, a paid one when the payment arrives. If the coach can't make it, they
propose a new time for that customer, or cancel the whole date. All times are India time (IST).

**A trial slot** (`coaches/{id}.trialSlots`, set by the coach in the app or by an admin):

| Field                      | Meaning                                                                                               |
| -------------------------- | ----------------------------------------------------------------------------------------------------- |
| `days`                     | `"daily"` or weekdays, e.g. `["sat", "sun"]`                                                          |
| `start`, `durationMinutes` | e.g. `"07:00"`, 60 (15–240, steps of 15; on the quarter hour; ends by midnight)                       |
| `mode`, `venueKey`         | `venue` + one of the coach's venues, or `home` (the customer's address; capacity always 1)            |
| `sportId`                  | One of the coach's sports                                                                             |
| `capacity`                 | Bookings per date (1 = one-to-one; more = a group trial). Full dates are shown with `full: true`      |
| `price`                    | ₹ per booking, 0 = free                                                                               |
| `ageGroups`, `skillLevels` | Who it is for (kids up to 12, teens 13–17, adults 18+; `[]` skill levels = any). Others can't book it |
| `validFrom`, `validUntil`  | Optional date range (e.g. a summer camp)                                                              |
| `note`                     | Shown to customers (what to bring, where to meet)                                                     |

Slots of one coach can't overlap. Editing a slot or retiring it (`DELETE`) changes only new
bookings: booked trials keep their time, price and venue. Capacity can't go below what is already
booked on any date. To drop a booked date the coach cancels that date: every booking on it is
cancelled, paid ones are refunded in full automatically, and each customer gets a WhatsApp.

**Weekly working hours** (`availability`) are separate: one-to-one plan classes are picked inside
them. The coach sets them in the app (`PUT /api/coaches/me/availability`) or an admin does.

| Who              | Sets                                                                                                                                            |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| Coach (or admin) | Trial slots, cancelled dates, weekly working hours                                                                                              |
| Admin            | Trial settings (cut-off, refund %, reminder time, booking window, minimum notice)                                                               |
| Env              | `TRIAL_ALERT_WHATSAPP_NUMBERS`: TurfBuddie team numbers alerted on every new trial; `HELLOTICK_TRIAL_TEMPLATES`: approved templates per message |

**Statuses:** `awaiting_payment` (paid trial, time held for `BOOKING_HOLD_MINUTES`) → `confirmed` →
`completed` or `no_show` (marked by the coach after the start). A coach proposal makes it
`proposed` until the customer accepts (back to `confirmed`) or declines (`cancelled`, refund due).
`cancelled` and `expired` (hold ran out; shown as soon as the hold ends) end a trial. Refund
status: `none`, `due` (an admin refunds), `pending` (being sent, retried until Razorpay accepts
it), `refunded`, `failed` (automatic refund failed; an admin retries).

**Paid trials are confirmed only by the Razorpay webhook** (or the status read asking Razorpay).
A payment that can no longer become a trial is refunded in full automatically, with the reason
on the trial (`cancelReason`) and in the WhatsApp message: the booking was cancelled before the
payment arrived, the date was cancelled, the slot filled up or was retired after the hold ran
out, the customer booked another trial with the coach meanwhile, the trial time passed, the coach
is no longer active, or the amount paid did not match. A second payment on the same order refunds only that payment.

| Endpoint                                                                                              | Auth      | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ----------------------------------------------------------------------------------------------------- | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET /api/coaches/:coachId/trial-times?sportId=&mode=`                                                | Public    | `{ trial: { available, priceFrom, priceLabel }, days: [{ date, day, slots: [{ id, start, end, durationMinutes, mode, venue, sport, capacity, booked, spotsLeft, full, price, priceLabel, ageGroups, skillLevels, note }] }] }` for the next `bookingWindowDays`. Times the coach is busy (a class, a moved trial) and times too soon are left out                                                                                                                                                                                                                                                                              |
| `POST /api/coaches/:coachId/trials`                                                                   | Logged in | `{ slotId, date, forWhom: self/child, studentName, studentAge, skillLevel: beginner/intermediate/advanced, homeArea + homeAddress (@Home slots) }`; the student fields may also come nested as `student: { forWhom, name, age, skillLevel }`. `201 { trial, payment }`; `payment` (Razorpay order: `orderId`, `amount` in paise, `keyId`, `holdExpiresAt`) only for paid trials. Booking the same slot and date again while it is unpaid (double tap, reopened app) returns the same trial and order; another one answers 409 until it is paid or cancelled. Full → 409; student outside the slot's age groups or levels → 400 |
| `GET /api/payments/:paymentId` (paid trials)                                                          | Logged in | After Razorpay Checkout closes, poll until `payment.status` is final (`paymentId` = the trial id, from the booking response; `result` `{ trialId }`). The Razorpay webhook confirms the payment; a time taken meanwhile is refunded automatically. Refunds (cancel %, admin) go through the refund engine and are retried                                                                                                                                                                                                                                                                                                      |
| `GET /api/coaching/trials`, `GET /api/coaching/trials/:id`                                            | Logged in | The customer's trials (with `canCancel`, `canReschedule`, `proposal`, `refund`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `POST /api/coaching/trials/:id/cancel`, `/reschedule` `{ slotId, date }` (same price and mode)        | Logged in | Until `cancelCutoffHours` before the start (default 4). Cancelling refunds `customerCancelRefundPercent` (default 100) automatically. Unpaid holds can always be cancelled (call it when Checkout is closed without paying; it frees the time at once). Razorpay is asked first: already paid → the trial is confirmed instead; still authorizing → 409; Razorpay unreachable → 502                                                                                                                                                                                                                                            |
| `POST /api/coaching/trials/:id/accept-proposal` `{ proposedStart? }`, `/decline-proposal`             | Logged in | Accept the coach's new time (one transaction under the coach's lock: re-checked and still free, else 409; `proposedStart` = the `proposal.start.at` shown, 409 if the coach changed it), or decline it (cancelled, a paid trial refunded in full automatically: `refund.status` `pending` -> `refunded` via the Razorpay webhook, `failed` -> admin refund or offline)                                                                                                                                                                                                                                                         |
| `GET /api/coaches/me/trials?period=upcoming\|past`                                                    | Coach     | The coach's trials with the customer's name and phone (unpaid ones are not shown)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `GET`, `POST /api/coaches/me/trial-slots`                                                             | Coach     | List / add trial slots (fields above). `201 { slot, slots }`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `PATCH`, `DELETE /api/coaches/me/trial-slots/:slotId`                                                 | Coach     | Change a slot (any field; `active: true` brings a retired one back) / retire it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `POST /api/coaches/me/trial-slots/:slotId/cancel-date` `{ date, reason }`                             | Coach     | No trial that day: bookings cancelled, paid ones refunded in full, customers told. `{ slot, cancelledTrials }`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `PUT /api/coaches/me/availability` `{ availability: [{ day: 'mon', start: '06:00', end: '09:00' }] }` | Coach     | Weekly working hours for one-to-one plans (no overlaps, windows within one day)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `POST /api/coaches/me/trials/:id/propose` `{ date, time, reason? }`                                   | Coach     | The coach can't make it: proposes another free time for this customer. The old slot place is released at once, the new time is held; no answer by then -> cancelled and refunded                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `POST /api/coaches/me/trials/:id/complete`, `/no-show`                                                | Coach     | After the start time (no refund for a no-show)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `/api/admin/coaches/:id/trial-slots...`, `PUT /api/admin/coaches/:id/availability`                    | Admin     | The same slot and hours endpoints for any coach                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `GET /api/admin/coaching/trials?status=&coachId=&refund=due`                                          | Admin     | All trials with payment and refund details                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `POST /api/admin/coaching/trials/:id/cancel` `{ reason }`                                             | Admin     | Cancel (a paid trial becomes refund due; an unpaid one's payment is closed, and a payment still arriving is refunded)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `POST /api/admin/coaching/trials/:id/refund` `{ offline? }`                                           | Admin     | Refund a due or failed refund through Razorpay, or record one made outside Razorpay (`offline: true`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `GET`, `PUT /api/admin/coaching/trial-settings`                                                       | Admin     | `cancelCutoffHours` (4), `customerCancelRefundPercent` (100), `reminderMinutesBefore` (120), `bookingWindowDays` (14), `minLeadMinutes` (120), `slotStepMinutes` (30)                                                                                                                                                                                                                                                                                                                                                                                                                                                          |

A booking must be at least `minLeadMinutes` ahead and within `bookingWindowDays`, on a date the
slot runs, with a place left, at a time the coach is free. Bookings, slot edits and cancelled
dates for a coach all run in a transaction that locks that coach (`coachTrialLocks/{coachId}`),
so a slot never takes more than its capacity.

**WhatsApp messages:** trial booked (customer, coach, team numbers), coach's new time (customer),
customer rescheduled, cancelled or accepted (coach), cancellation and refund (customer), and
reminders before the start (customer and coach). Each event uses the template named in
`HELLOTICK_TRIAL_TEMPLATES` (`event:templateName,...`), otherwise plain text, which WhatsApp only
delivers within 24 hours of the person's last message. Template variables per event are in
`TEMPLATE_PARAMS` in [src/modules/coaching/trial-notifications.js](src/modules/coaching/trial-notifications.js).

**Background job:** `npm run coaching:jobs` releases unpaid holds and sends reminders. Run
it every 15 minutes (the deployed server runs it on its own schedule).

### Coaching: plans and payments (chunk 3a)

Coaches sell monthly plans. The customer pays the coach's price plus a platform fee (covers
Razorpay's charges); TurfBuddie keeps the fee and a commission per student per month, and the
coach's share is owed to them and paid by hand by an admin. Cancelling an
active plan, attendance and make-up sessions: chunk 3b below; autopay, the coach earnings
screen and GST invoices in chunk 3c.

| Plan format  | What the coach sets                                                        | What the customer picks                        |
| ------------ | -------------------------------------------------------------------------- | ---------------------------------------------- |
| `group`      | Venue, fixed days and start time (`schedule`, one per session), `capacity` | The batch                                      |
| `one_to_one` | Venue or @Home, `sessionsPerWeek`                                          | Weekly `slots` inside the coach's weekly hours |

Every plan has `sessionMinutes` (30-180, steps of 15) and a price per length: `prices: [{ months:
1 \| 3 \| 6 \| 12, price }]` (a cheaper long plan is the discount). Days, times, format and place
can't change while students hold a plan (create a new plan instead); prices, name and capacity
can. Group batch times and one-to-one slots are blocked for trials and for other students (same
per-coach lock as trials).

**Money** (amounts in rupees; Razorpay gets paise):

|                                                                  | Example (₹2,500 for 1 month, commission ₹300) |
| ---------------------------------------------------------------- | --------------------------------------------- |
| Customer pays: price + `COACHING_PLATFORM_FEE_RATE` (default 2%) | ₹2,500 + ₹50 = **₹2,550**                     |
| TurfBuddie keeps: platform fee + commission x months             | ₹50 + ₹300                                    |
| Coach receives (paid by hand): price - commission x months       | **₹2,200**                                    |

The commission is set per coach by an admin (`PUT /api/admin/coaches/:id/commission`); a coach's
plans can't be bought until it is set (it can be 0). No points or coupons on plans.

**Enrollment statuses:** `awaiting_payment` (seat or slots held for `BOOKING_HOLD_MINUTES`) →
`active` (from the payment day for the chosen months) → `ended` after the end date. `expired`: the
hold ran out (a late payment still activates it if the place is free, otherwise it is refunded in
full); `cancelled`: cancelled before paying. Renewing = paying again while active; the new period
starts the day after the current end date.

**Coach payouts (by hand):** coaches are paid outside the app for now, like turf owners (no
Razorpay Route). Each captured plan payment records the coach's share as owed
(`transfer.status: none`). An admin pays the coach (bank transfer, UPI...) and records it with
`POST /api/admin/coaching/plan-payments/:id/paid-offline { note }` (`paid_offline`). List what is
owed with `GET /api/admin/coaching/plan-payments?transfer=none`.

| Endpoint                                                                          | Auth      | Purpose                                                                                                                                                                                                                                                                            |
| --------------------------------------------------------------------------------- | --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/coaches/:coachId/plans`                                                 | Public    | Active plans: `prices` with `platformFee` and `total`, `seatsLeft` (group), `available`                                                                                                                                                                                            |
| `GET /api/coaches/:coachId/plans/:planId/slots`                                   | Public    | One-to-one: free weekly start times per weekday                                                                                                                                                                                                                                    |
| `POST /api/coaches/:coachId/plans/:planId/enroll`                                 | Logged in | `{ months, forWhom, studentName, studentAge, skillLevel, slots? (one-to-one), homeArea + homeAddress (@Home) }`. `201 { enrollment, payment }` (`payment`: `paymentId`, Razorpay `orderId`, `amount` in paise, `keyId`, `holdExpiresAt`, `breakdown`)                              |
| `GET /api/payments/:paymentId` (plans)                                            | Logged in | After Checkout closes, poll until `payment.status` is final (`paymentId` from the enroll/renew response). The Razorpay webhook confirms the payment; a place taken meanwhile is refunded automatically. Refunds (cancel, admin retry) go through the refund engine and are retried |
| `GET /api/coaching/enrollments`, `GET .../:id`                                    | Logged in | The customer's plans with dates, `daysLeft`, `canRenew` and payments (receipts)                                                                                                                                                                                                    |
| `POST /api/coaching/enrollments/:id/renew` `{ months }`                           | Logged in | Razorpay order for the next period                                                                                                                                                                                                                                                 |
| `POST /api/coaching/enrollments/:id/cancel`                                       | Logged in | Only before payment (frees the place)                                                                                                                                                                                                                                              |
| `GET`, `POST /api/coaches/me/plans`; `PATCH /api/coaches/me/plans/:planId`        | Coach     | Own plans with students, seats left and what the coach receives per length                                                                                                                                                                                                         |
| `GET /api/coaches/me/students?status=active\|ended`                               | Coach     | Students with schedule, place and the customer's phone                                                                                                                                                                                                                             |
| `GET /api/coaches/me/payout`                                                      | Coach     | The commission TurfBuddie keeps (`commissionPerStudentMonth`)                                                                                                                                                                                                                      |
| `GET`, `POST /api/admin/coaches/:id/plans`; `PATCH .../plans/:planId`             | Admin     | Manage a coach's plans                                                                                                                                                                                                                                                             |
| `GET /api/admin/coaches/:id/finance`; `PUT .../commission`                        | Admin     | Commission                                                                                                                                                                                                                                                                         |
| `GET /api/admin/coaching/enrollments?coachId=&status=`, `GET .../enrollments/:id` | Admin     | All plans (with payments)                                                                                                                                                                                                                                                          |
| `GET /api/admin/coaching/plan-payments?coachId=&status=&transfer=`                | Admin     | Payments with commission, coach share, refund and payout status (`transfer=none`: owed to the coach)                                                                                                                                                                               |
| `POST /api/admin/coaching/plan-payments/:id/paid-offline { note }`                | Admin     | Record that the coach's share was paid by hand                                                                                                                                                                                                                                     |
| `GET`, `PUT /api/admin/coaching/plan-settings`                                    | Admin     | `renewalReminderDays` (3)                                                                                                                                                                                                                                                          |

**Razorpay webhook events** (`<API>/api/payment/webhook`): `payment.captured`, `payment.failed`,
`refund.processed`, `refund.failed`.

**WhatsApp messages:** purchase receipt (customer), new student (coach), every purchase (team:
`COACHING_ALERT_WHATSAPP_NUMBERS`, defaults to the trial numbers), renewal reminder, payment
failed, refund. Templates: `HELLOTICK_PLAN_TEMPLATES` (`event:templateName,...`); variables per
event in `TEMPLATE_PARAMS` in [src/modules/coaching/plan-notifications.js](src/modules/coaching/plan-notifications.js).

**Background job:** `npm run coaching:jobs` (every 15 minutes) also releases unpaid plan holds,
ends finished plans and sends renewal reminders.

### Coaching: sessions, attendance and cancelling (chunk 3b)

Sessions come from the plans' weekly schedules (a batch session covers all its students that
day; one-to-one, each student's slots). They are not stored up front: a session is written when
the coach marks it. Ids are fixed: `g_<planId>_<date>_<HHmm>` (batch), `o_<enrollmentId>_<date>_<HHmm>`
(one-to-one), `m_<id>` (make-up).

- **Attendance:** after a session starts, the coach marks each student `present` or `absent`
  (changeable for `attendanceEditDays`, default 3).
- **Coach can't make it / leave:** the session (or every session in the leave range) becomes
  `coach_missed`; students are told on WhatsApp and are owed a make-up.
- **Make-ups:** the coach schedules one per missed session at a free time (it blocks trials and
  new weekly slots), up to `makeupWindowDays` (30) after the plan ends.
- **Cancelling an active plan** (client rule): no refund, except `cancelRefundPercent` (50%) of
  one month's price of the current period when attendance in that period is below
  `cancelAttendanceBelowPercent` (40%). Periods paid ahead that haven't started are refunded in
  full. The platform fee and the commission are not returned: the refund is taken back from the
  coach's share (reduced if the coach was not paid yet, otherwise flagged for the admin to recover
  from the coach). The seat or slots are freed.
  Admins can cancel with their own refund amount for the current period.

| Endpoint                                                                                           | Auth      | Purpose                                                                                                                         |
| -------------------------------------------------------------------------------------------------- | --------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/coaches/me/sessions?from=&to=`                                                           | Coach     | Sessions (default the next 7 days) with students and attendance                                                                 |
| `POST /api/coaches/me/sessions/:sessionId/attendance` `{ attendance: [{ enrollmentId, status }] }` | Coach     | Mark present / absent                                                                                                           |
| `POST /api/coaches/me/sessions/:sessionId/missed` `{ reason? }`                                    | Coach     | Can't take it: make-up owed                                                                                                     |
| `POST /api/coaches/me/leave` `{ from, to, reason? }`                                               | Coach     | Leave (at most 31 days)                                                                                                         |
| `POST /api/coaches/me/makeups` `{ makeupFor, date, start }`; `POST .../makeups/:sessionId/cancel`  | Coach     | Schedule / cancel a make-up                                                                                                     |
| `GET /api/coaching/enrollments/:id/sessions`                                                       | Logged in | The student's sessions (`present`, `absent`, `coach_missed`, `upcoming`, make-ups) and `stats` (attendance %, make-ups owed)    |
| `GET /api/coaches/me/ledger?groupBy=day\|month&type=all\|trial\|plan&from=&to=&limit=&cursor=`     | Coach     | Ledger: trials + plan payments by India day / month, earnings, payouts and the profile (admin: `/api/admin/coaches/:id/ledger`) |
| `GET /api/coaching/enrollments/:id/cancel-preview`                                                 | Logged in | What cancelling now would refund                                                                                                |
| `POST /api/coaching/enrollments/:id/cancel`                                                        | Logged in | Cancel (before payment, or an active plan)                                                                                      |
| `POST /api/admin/coaching/enrollments/:id/cancel` `{ reason, refundAmount? }`                      | Admin     | Cancel; `refundAmount` overrides the rule for the current period                                                                |
| `GET /api/admin/coaching/enrollments/:id/sessions`                                                 | Admin     | A student's sessions                                                                                                            |
| `POST /api/admin/coaching/plan-payments/:id/refund` `{ offline? }`                                 | Admin     | Retry a failed refund, or record one made outside Razorpay                                                                      |

Plan settings (`PUT /api/admin/coaching/plan-settings`) also hold `cancelRefundPercent`,
`cancelAttendanceBelowPercent`, `attendanceEditDays` and `makeupWindowDays`. New WhatsApp events:
`plan_session_cancelled`, `plan_makeup_scheduled`, `plan_cancelled`, `plan_student_left_coach`.

### Fill My Squad (find a player)

A team that is short of players finds one. Players list themselves as available (sport, city,
area, an India-time window on one day, skill level); other logged-in users browse them and
contact them through the WhatsApp link. After the game the captain reports whether the player
showed up, which builds the player's reliability and earns them loyalty points.

- **One open listing per sport** per player. A listing covers at most 12 hours, up to 7 days
  ahead, and drops out of browsing once its end time has passed (no job needed).
- **Picking:** the first captain who picks a player gets them (the listing leaves browsing).
  Nobody picks themselves; a picked player can no longer remove the listing.
- **Outcome:** only the captain who picked, once, after the start: `played` (optional rating
  1-5, credits `SQUAD_PLAY_POINTS` loyalty points, default 10, `0` = off) or `no_show`.
  Reliability (`played`, `noShows`, average rating) is kept in `users/{uid}.squadStats` and
  shown when browsing.
- Name and phone come from the player's profile (or the phone they logged in with). The phone
  is visible only to logged-in users.

| Endpoint                                                                                          | Auth      | Purpose                                                                                                                   |
| ------------------------------------------------------------------------------------------------- | --------- | ------------------------------------------------------------------------------------------------------------------------- |
| `POST /api/squad/listings` `{ sport, city, area?, date, from, to, skillLevel, position?, note? }` | Logged in | List myself. `skillLevel`: `beginner`, `intermediate`, `pro`. `201 { listing }`; `409` when already listed for that sport |
| `GET /api/squad/listings?sport=&city=&date=`                                                      | Logged in | Other players available, earliest first, with `phone`, `whatsappLink` and `reliability`                                   |
| `GET /api/squad/listings/me`                                                                      | Logged in | My listings (`status`, `expired`, `pickedByName`, `outcome`, `rating`)                                                    |
| `GET /api/squad/listings/picked`                                                                  | Logged in | Players I picked as a captain, with `canReport`                                                                           |
| `DELETE /api/squad/listings/:listingId`                                                           | Logged in | Remove my listing (while not picked)                                                                                      |
| `POST /api/squad/listings/:listingId/pick`                                                        | Logged in | Take this player for my game                                                                                              |
| `POST /api/squad/listings/:listingId/outcome` `{ outcome: played \| no_show, rating? }`           | Logged in | Report after the start: `{ listing, pointsCredited }`                                                                     |

Listings live in `squadListings` (see `src/modules/squad/listing.model.js`).

### WhatsApp chatbot and notifications (phase 6)

HelloTick posts every incoming WhatsApp message to `POST /api/hellotick/webhook`
([src/modules/whatsapp/](src/modules/whatsapp/)). The chatbot keeps the old menus, commands
and replies:

- **PLAYERS**: city, then turf, then today's slots (from `Turfs.timeSlots`, India time), then a
  link to the web booking page (`<WEB_APP_URL>/turfs/<id>?date=&slot=`). Payment happens on the web.
- **OWNERS**: the owner panel opens only when the message comes **from** a phone number on an
  owner account (checked on every message). Commands: `SLOTS [date]`, `BOOK 5PM`,
  `BLOCK 6 TO 8 PM`, `UNBLOCK 7AM`, `CLOSE ALL [date]`, `OPEN ALL [date]`, `REPORT [date]`,
  `CANCEL <ref>`, `LOGOUT`. Cancelling a paid booking does not refund it automatically (as before);
  the reply asks the owner to refund manually.

Notifications are sent once, when a payment is confirmed (webhook, status check or job):

| When                                                          | To      | Template variables (in order)                                                              |
| ------------------------------------------------------------- | ------- | ------------------------------------------------------------------------------------------ |
| Turf booking or completed split payment                       | Player  | `HELLOTICK_BOOKING_CUSTOMER_TEMPLATE`: customer name, turf, date, time, amount, booking id |
| Turf booking or completed split payment                       | Owner   | `HELLOTICK_BOOKING_OWNER_TEMPLATE`: turf, customer name, date, time, amount, booking id    |
| Tournament team registered                                    | Captain | plain text                                                                                 |
| Automatic refund (slot taken, split expired, tournament full) | Payer   | plain text                                                                                 |

Without a template, plain text is sent; WhatsApp only delivers it within 24 hours of the
person's last message to the business number. Ask HelloTick to approve utility templates with the
variables above, then set the template names.

HelloTick setup: webhook URL `https://<api-host>/api/hellotick/webhook`, header
`x-webhook-secret: <HELLOTICK_WEBHOOK_SECRET>`, event `message.received`. Add a Firestore TTL
policy on the `expireAt` field for `whatsappSessions`, `whatsappProcessedMessages` and
`whatsappChatLogs`.

### Behaviour changes in migrated routes

URLs, request bodies and success responses are unchanged, and errors keep the old `{ "error": "<message>" }` shape. These changes are deliberate:

| Route                                                                     | Change                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Why                                                                                                                                   |
| ------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/turfs`, `GET /api/turfs/:turfId`                                | Now **admin only**; `hellotickApiKey` is never returned                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | They returned every booking with customers' names and phone numbers, plus the partner API key, to anyone. Only admin pages call them. |
| `GET /api/turfs/:turfId/bookings`                                         | `bookings[]` items only contain `turfId, timeSlot(s), daySlot, monthSlot, status, holdExpiresAt`; an invalid `date` answers 400                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Other customers' details were exposed on the public booking page, which only uses `bookedSlots`.                                      |
| `GET /api/turfs/popular`                                                  | Counts real bookings from `Turfs.timeSlots` (cancelled excluded)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | The old route counted a `Bookings` collection that does not exist, so every count was 0.                                              |
| `POST /api/tournaments`                                                   | Now **admin only**, body validated; optional `org` (name, type, registrationNumber, contactEmail, `ytd` figures)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Anyone could create tournaments.                                                                                                      |
| `GET /api/tournaments/my-registrations[/:registrationId]`                 | New: the caller's registrations (Bearer). Detail is owner only (403), with the full tournament incl. `org`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |                                                                                                                                       |
| `GET /api/tournaments/:id/teams`                                          | Phone numbers only for admins                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Captain and player phone numbers were public.                                                                                         |
| `POST /api/webhook/block-slot`                                            | Signature compared in constant time; a taken slot answers 409 instead of 500; cancelled bookings no longer block                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Correct status codes, timing-safe check.                                                                                              |
| Admin routes                                                              | Non-admins get 403 (was 401)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | 401 = not logged in, 403 = logged in without permission.                                                                              |
| `POST /api/loyalty/add`                                                   | **Requires `paymentId`**. Points = the caller's active bookings paid with it × 25 (the client's `slots` is ignored); once per payment (409 after)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Anyone could credit themselves any amount (`{ "slots": 1000 }` = 25,000 points). Web app change: send `paymentId` from Razorpay.      |
| `POST /api/loyalty/redeem`                                                | Missing account or insufficient balance answer 400 (was 500); points must be a whole number                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Correct status codes.                                                                                                                 |
| `POST /api/referrals`                                                     | Bonuses configurable (`REFERRAL_REFERRER_POINTS` 100, `REFERRAL_REFEREE_POINTS` 25); history always matches the balance; already-referred answers 400                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | The old route credited 25 but logged 50 for the new user.                                                                             |
| `POST /api/admin/owners`                                                  | The new account also gets the `role: "owner"` claim                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Owner checks without a database read.                                                                                                 |
| `GET /api/admin/users/:uid/bookings`                                      | Upcoming/past by the **play date** (from `monthSlot`); `date` = play date, new `bookedAt` = when it was booked                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | The old route sorted by booking time, so games booked earlier for later dates showed as past.                                         |
| `POST /api/admin/users/:uid/reset-password`                               | Refused for admin accounts (403); unknown users 404; the user is signed out everywhere afterwards                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | An admin could take over another admin account; old sessions stayed valid after a reset.                                              |
| `POST /api/turfs`, `PUT /api/turfs/:turfId`                               | Images must be JPEG, PNG or WebP, at most 5 MB; `ownerId` must exist; name, address and a positive price are required                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Any file of any size was accepted; invalid data was stored.                                                                           |
| `/api/v1/*` API key                                                       | Dedicated `V1_API_KEYS` (hashed, constant-time); per-venue keys only work for their venue; `HELLOTICK_API_KEY` accepted only while `V1_ACCEPT_LEGACY_HELLOTICK_KEY=true`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Our outbound HelloTick key also unlocked every venue and owner; venue keys were not scoped.                                           |
| `/api/v1/owner/*`                                                         | **`owner_phone` required** (query for GET, body for POST) and must match a phone on the owner's account; `verify-email` takes `{ email, owner_phone }`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Anyone with the key and an owner's email could read their customers and revenue and block slots. _HelloTick bot change needed._       |
| `/api/v1/venues/:id/slots`, owner slots and dashboard                     | `booked_offline` counts as booked; expired holds count as free; statuses compared case-insensitively                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Offline bookings showed as free, so the bot could double-book them.                                                                   |
| `POST /api/v1/venues/:id/book`                                            | Transactional; stored as `"9 AM - 10 AM"` (web format); unpaid bookings are a 30-minute hold (`hold_expires_at`); secure unique `ref_code`; past dates refused                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Double bookings (race, and web/bot label mismatch); unpaid bookings blocked the slot forever; reference codes could repeat.           |
| `GET /api/v1/player/bookings`                                             | Phone matched in any format; `date` is the play date; `payment_status` can also be `expired` or `cancelled`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | `+91…` and 10-digit numbers did not match; `date` was the booking time.                                                               |
| `POST /api/v1/owner/slot/toggle`                                          | Transactional; unblock removes only owner/external blocks (never split-payment holds); an already-blocked slot answers success                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Unblock removed split-payment holds; a cancelled booking could be turned into a block.                                                |
| All `/api/v1` dates                                                       | "Today" (the default `date`) is the date in India (Asia/Kolkata); `date` must be `YYYY-MM-DD`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | From 00:00 to 05:30 IST the bot showed yesterday.                                                                                     |
| `POST /api/payment/webhook`                                               | Idempotent and transactional; a taken slot is **refunded automatically** (409 `refunded: true`); points credited/redeemed with the booking; signatures checked in constant time                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | The webhook crashed (server timestamp inside `arrayUnion`); conflicts kept the money without a booking.                               |
| `POST /api/tournaments/:id/register-team`, `GET /api/payments/:paymentId` | **Bearer required** to register and to read the payment (payer or admin); the registration's owner is the token uid; only the signed Razorpay webhook (or the server asking Razorpay) completes a payment. Closed or full tournaments and rosters larger than `teamSize` are refused **before** payment. Registering **holds a seat** until the payment expires (`tournaments.holds`, expired holds stop counting), so two people can never pay for the last seat; `POST /api/payments/:paymentId/cancel` (Checkout closed without paying) frees it at once, after checking with Razorpay that nothing was paid; a repeated register call by the same user resumes the same registration and order. Listing and details return `registeredTeams` (paid), `heldTeams` (being paid) and `slotsLeft`. A team that pays after its hold ran out and the seat is gone, after the tournament closed, or a second team, is refunded (refund engine, retried); unpaid registrations expire; idempotent | Fullness was only checked after payment (money kept, 500 returned); the webhook could not finish registrations.                       |
| `POST /api/hellotick/webhook`                                             | Secret **required** in production, compared in constant time, `x-webhook-secret` header (`?secret=` only while `HELLOTICK_WEBHOOK_ACCEPT_QUERY_SECRET=true`); duplicate message ids handled once atomically; no full payloads stored                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Without the env var anyone could drive the bot; retries raced past the duplicate check; every message was stored forever.             |
| WhatsApp owner panel                                                      | Owner = the **sender's** WhatsApp number (on an owner account), checked on every message; old "verified" sessions are ignored                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Anyone could type an owner's number and cancel bookings, block the day or read revenue.                                               |
| WhatsApp player flow                                                      | Slots from `Turfs.timeSlots` (expired holds free, offline bookings booked); "today" in India; only active turfs; nothing written to `pendingWhatsAppBookings` (nobody read it)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | The bot read a `Bookings` collection that does not exist, so every slot showed as free.                                               |
| WhatsApp `UNBLOCK`, `OPEN ALL`, `CANCEL`                                  | Transactional; never remove split-payment or checkout holds; secure `TB-DDMM-XXXX` refs                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | `OPEN ALL` released split-payment holds; refs could repeat.                                                                           |
| Booking notifications                                                     | Sent once when a payment is confirmed (by the webhook, a status check or a job); also for split payments, tournament registrations and refunds; templates supported                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Only the webhook sent them, as plain text that WhatsApp drops outside the 24-hour window.                                             |
