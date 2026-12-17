# Deploying on Vercel

The API runs on Vercel as one serverless function. [api/index.js](../api/index.js) exports the
Express app, and [vercel.json](../vercel.json) sends every path to it. [src/server.js](../src/server.js)
is not used on Vercel. It is still how the API runs locally (`npm run dev`) or on an ordinary server.

## How it differs from a normal server

| Normal server (`src/server.js`)                                                   | On Vercel                                                                                                                                                                       |
| --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `setInterval` order sweep every `ORDER_SWEEP_INTERVAL_SECONDS`                    | cron-job.org calls `/api/internal/jobs/orders` every minute                                                                                                                     |
| `npm run payments:jobs` / `coaching:jobs` / `notifications:jobs` from a scheduler | cron-job.org calls `/api/internal/jobs/{payments,coaching,notifications}`                                                                                                       |
| Work not awaited after the response just keeps running                            | It goes through `runInBackground()` ([src/core/background.js](../src/core/background.js)), which hands it to Vercel's `waitUntil` so the function stays alive until it finishes |
| Request body: no platform limit                                                   | 4.5 MB per request. Each upload is capped at 4 MB, and a form with several files must stay under 4.5 MB in total                                                                |

The job endpoints accept GET or POST with `Authorization: Bearer <CRON_SECRET>`.
Without the secret they answer 401. Every job is idempotent, so an overlapping or repeated run
does no harm.

## Plan: Hobby, with an outside scheduler

The project is on the **Hobby** plan. Hobby allows a Vercel Cron job at most once a day, and it
**refuses a deployment** whose `vercel.json` schedules crons more often. So `vercel.json` has no
`crons` block. Instead, [cron-job.org](https://cron-job.org) (free, runs as often as every minute)
calls the job URLs. Its free plan allows every-minute schedules and custom headers, with a
30 s request timeout:

| Job                                              | Schedule         |
| ------------------------------------------------ | ---------------- |
| `https://<host>/api/internal/jobs/orders`        | every minute     |
| `https://<host>/api/internal/jobs/payments`      | every 5 minutes  |
| `https://<host>/api/internal/jobs/notifications` | every 5 minutes  |
| `https://<host>/api/internal/jobs/coaching`      | every 15 minutes |

For each job on cron-job.org:

- Method `GET`. cron-job.org waits at most 30 s for an answer. A job that takes longer still
  finishes on Vercel (up to 60 s), but cron-job.org records that run as failed.
- Under Advanced → Headers, add `Authorization` with the value `Bearer <CRON_SECRET>`.
- Turn on failure notifications, so a broken job is noticed.

GitHub Actions `schedule` is not a good fit: it runs at most every 5 minutes, is often late by 10
minutes or more, and for a private repo every run counts against the free Actions minutes.

Hobby limits to keep in mind:

- Functions run for at most 60 s (`maxDuration` in `vercel.json`).
- Vercel's terms allow Hobby only for **personal, non-commercial** use. A live app that takes
  payments needs the Pro plan. Moving to Pro needs no code change: add the `crons` block below to
  `vercel.json`, raise `maxDuration` to 300, and remove the cron-job.org jobs. Vercel Cron sends
  `Authorization: Bearer <CRON_SECRET>` by itself.

```json
"crons": [
  { "path": "/api/internal/jobs/orders", "schedule": "* * * * *" },
  { "path": "/api/internal/jobs/payments", "schedule": "*/5 * * * *" },
  { "path": "/api/internal/jobs/notifications", "schedule": "*/5 * * * *" },
  { "path": "/api/internal/jobs/coaching", "schedule": "*/15 * * * *" }
]
```

## Steps

1. **Import the repo.** On vercel.com, choose Add New → Project and select the GitHub repo.
   - Framework preset: **Other**. Leave the build command empty and the output directory unset.
   - Install command: `npm ci`.
   - Production branch: `main`. Every other branch gets a Preview deployment.
2. **Node version.** In Settings → General, choose Node.js **22.x** (matches `.nvmrc` and
   `engines`).
3. **Environment variables** (Settings → Environment Variables). `.env.*` files and `secrets/`
   are never deployed, so every value goes in here. Use `.env.example` as the list.
   - `NODE_ENV=production`
   - `FIREBASE_SERVICE_ACCOUNT_KEY`: the service account JSON on **one line**.
     `FIREBASE_SERVICE_ACCOUNT_PATH` does not work, because the file is not deployed.
   - `CRON_SECRET`: a random value, at least 16 characters (`openssl rand -hex 32`). The same
     value goes in the cron-job.org headers.
   - `TRUST_PROXY=true`, `LOG_FORMAT=json`, `LOG_COLORS=false`
   - `CORS_ORIGINS`: the web app's origins.
   - The rest that production requires: `WEBHOOK_SECRET`, `OTP_HMAC_SECRET`, `RAZORPAY_*`,
     `HELLOTICK_*`, SMTP, `WEB_APP_URL`, templates, …
   - Leave `PORT` unset. `ORDER_SWEEP_INTERVAL_SECONDS` has no effect on Vercel.
   - Scope the values per environment: **Preview** gets the DEV Firebase project and Razorpay
     test keys, and **Production** gets the live ones.
4. **Deploy**, then check `GET https://<project>.vercel.app/health`.
5. **Set up the jobs** on cron-job.org (see the plan section above). Before that, run one by
   hand: `curl -H "Authorization: Bearer $CRON_SECRET" https://<host>/api/internal/jobs/orders`
   should answer `{ "success": true, "data": { "job": "orders", ... } }`.
6. **Point the webhooks at the new URL.**
   - Razorpay: `https://<host>/api/payment/webhook`, with the events listed in `.env.example`.
   - HelloTick: `https://<host>/api/hellotick/webhook`.
7. **Custom domain (optional).** In Settings → Domains, add e.g. `api.turfbuddie.com` and its DNS
   record, then update the webhook URLs and the apps' base URL.
8. **Watch the logs** (Project → Logs) for the first day. Look for the `Scheduled job finished`
   lines and for webhooks answering 200.

The region is `bom1` (Mumbai), set in `vercel.json`. Functions may run for up to 60 s (the Hobby limit).

## Deploying from the CLI

`vercel deploy` uploads the local folder. [.vercelignore](../.vercelignore) keeps `secrets/` and
`.env.*` out of the upload. Deploying from Git is preferred.
