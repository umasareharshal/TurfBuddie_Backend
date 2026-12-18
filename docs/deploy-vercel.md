# Deploying on Vercel

The API runs on Vercel as one serverless function. [api/index.js](../api/index.js) exports the
Express app, and [vercel.json](../vercel.json) sends every path to it. [src/server.js](../src/server.js)
is not used on Vercel. It is still how the API runs locally (`npm run dev`) or on an ordinary server.

## How it differs from a normal server

| Normal server (`src/server.js`)                                                                 | On Vercel                                                                                                                                                                       |
| ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `setInterval` order sweep every `ORDER_SWEEP_INTERVAL_SECONDS`                                  | cron-job.org calls `/api/internal/jobs/orders` every minute                                                                                                                     |
| `npm run payments:jobs` / `turf:jobs` / `coaching:jobs` / `notifications:jobs` from a scheduler | cron-job.org calls `/api/internal/jobs/{payments,turf,coaching,notifications}`                                                                                                  |
| Work not awaited after the response just keeps running                                          | It goes through `runInBackground()` ([src/core/background.js](../src/core/background.js)), which hands it to Vercel's `waitUntil` so the function stays alive until it finishes |
| Request body: no platform limit                                                                 | 4.5 MB per request. Each upload is capped at 4 MB, and a form with several files must stay under 4.5 MB in total                                                                |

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
| `https://<host>/api/internal/jobs/turf`          | every 5 minutes  |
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
  { "path": "/api/internal/jobs/turf", "schedule": "*/5 * * * *" },
  { "path": "/api/internal/jobs/notifications", "schedule": "*/5 * * * *" },
  { "path": "/api/internal/jobs/coaching", "schedule": "*/15 * * * *" }
]
```

## Environments and how they deploy

GitHub Actions deploys; Vercel only hosts. `vercel.json` turns off Vercel's own Git deployments
(`"git": { "deploymentEnabled": false }`), so nothing reaches Vercel without passing CI and Security
first. Details: [CI_CD_WORKFLOW.md](CI_CD_WORKFLOW.md#deployment-vercel).

| Environment | Vercel environment | Deployed by                                                       | Credentials                                  |
| ----------- | ------------------ | ----------------------------------------------------------------- | -------------------------------------------- |
| Staging     | Preview            | `deploy-staging.yml`, on every push to `develop` once checks pass | DEV Firebase project, Razorpay **test** keys |
| Production  | Production         | `release.yml`, on a `vX.Y.Z` tag on `main` once checks pass       | Production Firebase, Razorpay **live** keys  |

## Setup (once)

1. **Create and link the project** from a terminal in the repository:

   ```bash
   npm i -g vercel
   vercel login
   vercel link        # create a new project, e.g. turfbuddie-backend
   ```

   `vercel link` writes `.vercel/project.json` (git-ignored) with `orgId` and `projectId`.
   Do not connect the Git repository in the Vercel dashboard; deployments come from GitHub
   Actions (and `vercel.json` disables Git deployments in case it is connected).

2. **Project settings** (vercel.com → the project → Settings):
   - General → Node.js Version: **22.x** (matches `.nvmrc` and `engines`). Framework preset
     **Other**; the install command comes from `vercel.json`.
   - Deployment Protection → **Vercel Authentication: off**. Otherwise every Preview (staging) URL
     asks for a Vercel login, and the apps, Razorpay test webhooks and cron-job.org cannot reach
     staging. (Alternative: keep it on and use "Protection Bypass for Automation", which every
     caller would have to send.)

3. **Environment variables** (Settings → Environment Variables). `.env.*` files and `secrets/` are
   never deployed, so every value goes in here, once for **Production** and once for **Preview**.
   Use `.env.example` as the list.
   - `NODE_ENV=production` in both. Staging then checks the same required settings as production,
     filled with DEV and test values.
   - `FIREBASE_SERVICE_ACCOUNT_KEY`: the service account JSON on **one line** (production project
     for Production, DEV project for Preview). `FIREBASE_SERVICE_ACCOUNT_PATH` does not work,
     because the file is not deployed.
   - `CRON_SECRET`: a random value, at least 16 characters (`openssl rand -hex 32`), **different**
     for Production and Preview. The same value goes in that environment's cron-job.org headers.
   - `TRUST_PROXY=true`, `LOG_FORMAT=json`, `LOG_COLORS=false`
   - `CORS_ORIGINS`: the web app's origins (the staging web app for Preview).
   - The rest that production requires: `WEBHOOK_SECRET`, `OTP_HMAC_SECRET`, `RAZORPAY_*` (live
     keys for Production, test keys for Preview), `HELLOTICK_*`, SMTP, `WEB_APP_URL`, templates, …
   - Leave `PORT` unset. `ORDER_SWEEP_INTERVAL_SECONDS` has no effect on Vercel.

4. **GitHub secrets and variables**: see
   [CI_CD_WORKFLOW.md](CI_CD_WORKFLOW.md#1-secrets-and-variables-manual) (`VERCEL_TOKEN`,
   `VERCEL_ORG_ID`, `VERCEL_PROJECT_ID`, `VERCEL_STAGING_ALIAS`, `VERCEL_PRODUCTION_URL`).

5. **First deployments**
   - Staging: merge to `develop` (or Actions → Deploy staging → Run workflow). The run summary
     shows the URL.
   - Production: release `v0.1.0` as in
     [BRANCHING_STRATEGY.md](BRANCHING_STRATEGY.md#release-workflow).
   - Check `GET https://<host>/health` on both.

6. **Scheduled jobs** on cron-job.org (see the plan section above), for production and, with
   longer intervals to save Hobby usage, for staging. Before that, run one by hand:
   `curl -H "Authorization: Bearer $CRON_SECRET" https://<host>/api/internal/jobs/orders`
   should answer `{ "success": true, "data": { "job": "orders", ... } }`.

7. **Webhooks**
   - Razorpay **live** mode: `https://<production host>/api/payment/webhook`; Razorpay **test**
     mode: `https://<staging host>/api/payment/webhook`. Events are listed in `.env.example`.
   - HelloTick: `https://<production host>/api/hellotick/webhook`.

8. **Custom domain (optional).** Settings → Domains: add e.g. `api.turfbuddie.com` (production)
   and its DNS record, then set `VERCEL_PRODUCTION_URL` to it and update the webhook URLs and the
   apps' base URL.

9. **Watch the logs** (Project → Logs) for the first day: `Scheduled job finished` lines and
   webhooks answering 200. Check Settings → Usage regularly: on Hobby, staging and production
   share the 4 hours of Active CPU a month.

The region is `bom1` (Mumbai), set in `vercel.json`. Functions may run for up to 60 s (the Hobby
limit).

## Rolling back

Vercel keeps every deployment. Project → Deployments → pick the last good production deployment →
**Instant Rollback** (or `vercel rollback`). Then fix forward with a new release; the next tag
deploys normally.

## Deploying from the CLI (emergencies only)

`vercel deploy --prod` from a laptop skips every check. [.vercelignore](../.vercelignore) keeps
`secrets/` and `.env.*` out of the upload. Prefer a hotfix release.
