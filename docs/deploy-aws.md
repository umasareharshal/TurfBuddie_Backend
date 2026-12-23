# Deploying to AWS (Lightsail containers)

The backend runs as a Docker container on **Amazon Lightsail container services**, in the
Mumbai region (`ap-south-1`). There are two environments, deployed by GitHub Actions
(`.github/workflows/deploy.yml`) after CI and Security pass:

| Deployed by            | Environment | Lightsail service | Firebase               | Razorpay  |
| ---------------------- | ----------- | ----------------- | ---------------------- | --------- |
| push to `develop`      | dev         | `turfbuddie-dev`  | DEV (`turfbuddie-dev`) | test keys |
| tag `vX.Y.Z` on `main` | prod        | `turfbuddie-prod` | production             | live keys |

Merging into `main` does not deploy: prod changes only when a version tag is pushed.

```text
push to develop / tag vX.Y.Z ──► Deploy workflow
                            ├─ Check release tag (tags: = package.json version, on main)
                            ├─ CI (lint, unit tests)          ┐ both must pass
                            ├─ Security (Semgrep, Trivy, ...) ┘
                            └─ build image ─► Trivy image scan ─► push to Lightsail
                               ─► new deployment (same settings, new image)
                               ─► Lightsail health check (/health) ─► traffic switches
                               ─► health check from GitHub
                               ─► GitHub Release (tags only)
```

- **Settings and secrets** live in each Lightsail service (environment variables of its
  deployment), entered once in the AWS console. They are never in GitHub or in the image. Each
  deploy copies the current settings and changes only the image.
- **GitHub signs in to AWS without keys** (OIDC): `infra/github-deploy-roles.yml` creates one IAM
  role per environment. The dev role (the `develop` branch) can deploy only to the service
  tagged `turfbuddie-env=dev`; the prod role (`v*` tags) only to `turfbuddie-env=prod`.
- **A failed deploy changes nothing**: Lightsail moves traffic only after the new container
  answers `/health`. The previous deployment keeps serving and the workflow fails.
- **Scheduled jobs** run inside the server (`src/modules/jobs/scheduler.js`): the order sweep
  every 60 s; payments, turf and notifications every 5 minutes; coaching every 15. No external
  scheduler is needed.

## Cost

| Item                                                          | Per month     |
| ------------------------------------------------------------- | ------------- |
| `turfbuddie-dev`: Nano (0.25 vCPU, 512 MB), 1 node            | about $7      |
| `turfbuddie-prod`: Nano, 1 node (Micro, 1 GB, about $10 more) | about $7      |
| HTTPS, load balancer, 500 GB transfer, image storage, logs    | included      |
| **Total**                                                     | **about $14** |

Prices without tax; check the Lightsail pricing page. Move prod to **Micro** (service >
Capacity > Change capacity) if its memory graph stays above about 80%.

## One-time setup

You need: AWS console access with administrator rights (for setup only), the
`.env.development` and `.env.production` files, the DEV Firebase key
(`secrets/firebase-dev.json`) and a **writable** production Firebase key, Razorpay test and live
keys.

### 1. Sign in and choose the region

1. Sign in at https://console.aws.amazon.com.
2. Search for **Lightsail** and open it. Lightsail has its own console.
3. In Lightsail, open the **Containers** tab.

### 2. Create the two container services

Do this twice: first `turfbuddie-dev`, then `turfbuddie-prod`.

1. **Create container service**.
2. **Container service location:** _Mumbai (ap-south-1)_. If another region shows, click
   **Change AWS Region**.
3. **Choose the capacity:** **Nano**, scale **1**.
4. **Set up your first deployment** → **Specify a custom deployment**. This first deployment is a
   placeholder (the official nginx image) that carries the settings. The first GitHub deploy
   replaces nginx with the backend.
   - **Container name:** `app`
   - **Image:** `nginx:stable-alpine`
   - **Environment variables:** add each setting from the table in
     [Environment variables](#environment-variables) below (key on the left, value on the right).
   - **Open ports:** `80`, protocol **HTTP**
   - **Public endpoint:** `app`, health check path `/`
5. **Identify your service:** name `turfbuddie-dev` (or `turfbuddie-prod`).
6. **Tags:** add a **key-value tag**, key `turfbuddie-env`, value `dev` (or `prod`). This is
   what lets the GitHub role deploy to this service only: without it, deploys fail with
   "not authorized".
7. **Create container service**. It takes about 5 to 10 minutes to become **Running**.
8. Copy the **Public domain** shown on the service page, for example
   `https://turfbuddie-dev.abc123xyz.ap-south-1.cs.amazonlightsail.com/`. Opening it shows
   the nginx welcome page until the first deploy.

#### Environment variables

Start from the matching `.env.development` (dev) or `.env.production` (prod) file and enter
every setting that has a value, with these changes:

| Key                                                             | Dev                                                                                                           | Prod                                       |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| `NODE_ENV`                                                      | `production` (dev runs production mode on DEV data)                                                           | `production`                               |
| `DEPLOY_ENV`                                                    | `dev` (label shown by `/health` and in logs; changes no behaviour)                                            | `prod`                                     |
| `FIREBASE_SERVICE_ACCOUNT_KEY`                                  | the whole content of `secrets/firebase-dev.json`                                                              | the whole content of the writable prod key |
| `FIREBASE_SERVICE_ACCOUNT_PATH`                                 | **leave out**                                                                                                 | **leave out**                              |
| `PORT`                                                          | leave out (the deploy sets `4000`)                                                                            | leave out                                  |
| `CRON_SECRET`                                                   | leave out (not used on AWS)                                                                                   | leave out                                  |
| `TRUST_PROXY`                                                   | `true`                                                                                                        | `true`                                     |
| `LOG_FORMAT` / `LOG_COLORS`                                     | `json` / `false`                                                                                              | `json` / `false`                           |
| `CORS_ORIGINS`                                                  | the test web app address(es)                                                                                  | the live web app address(es)               |
| `RAZORPAY_*`                                                    | **test** keys                                                                                                 | **live** keys                              |
| `*_DELIVERY`                                                    | not `log`: `OTP_DELIVERY=whatsapp`, `WHATSAPP_DELIVERY=hellotick`, `EMAIL_DELIVERY=smtp`, `PUSH_DELIVERY=fcm` | same                                       |
| `WEBHOOK_SECRET`, `OTP_HMAC_SECRET`, `HELLOTICK_WEBHOOK_SECRET` | required; different values from prod                                                                          | required                                   |

The app checks its settings at start: if one is missing or wrong, the container stops, the
deployment fails and the log names the setting (service > **Logs**).

About the production Firebase key: create it in the Firebase console > Project settings >
**Service accounts** > **Generate new private key**. Paste its content into Lightsail, then
delete the downloaded file. Never commit it and never use it on a laptop.

### 3. Create the GitHub deploy roles (CloudFormation)

1. In the AWS console (not Lightsail), open **CloudFormation**, region **Asia Pacific (Mumbai)**.
2. **Create stack** > **With new resources** > **Upload a template file** > choose
   `infra/github-deploy-roles.yml` from the repository > **Next**.
3. **Stack name:** `turfbuddie-github-deploy`. Parameters:
   - `GitHubRepository`: `umasareharshal/TurfBuddie_Backend` (the default)
   - `GitHubRepositoryWithIds`: `umasareharshal@359440597/TurfBuddie_Backend@1500841957` (the
     default: GitHub's sign-in token names the repository with its owner and repository ids)
   - `CreateOidcProvider`: `true`, unless **IAM > Identity providers** already lists
     `token.actions.githubusercontent.com` (then `false`)
4. **Next**, **Next**, tick **I acknowledge that AWS CloudFormation might create IAM resources
   with custom names**, **Submit**.
5. When the status is **CREATE_COMPLETE**, open the **Outputs** tab and copy `DevRoleArn` and
   `ProdRoleArn`.

### 4. GitHub settings

**Settings > Secrets and variables > Actions > Variables > New repository variable.** These are
not secrets: none of them gives access on its own.

| Variable                 | Value                                                 |
| ------------------------ | ----------------------------------------------------- |
| `AWS_REGION`             | `ap-south-1`                                          |
| `AWS_ROLE_ARN_DEV`       | `DevRoleArn` from step 3                              |
| `AWS_ROLE_ARN_PROD`      | `ProdRoleArn` from step 3                             |
| `LIGHTSAIL_SERVICE_DEV`  | `turfbuddie-dev`                                      |
| `LIGHTSAIL_SERVICE_PROD` | `turfbuddie-prod`                                     |
| `DEV_URL`                | dev public domain from step 2 (or the custom domain)  |
| `PROD_URL`               | prod public domain from step 2 (or the custom domain) |

**Settings > Actions > General > Actions permissions:** in the allowed actions list, add
`aws-actions/configure-aws-credentials@*`.

Until `AWS_ROLE_ARN_*` and `LIGHTSAIL_SERVICE_*` are set, the Deploy workflow still builds and
scans the image, then skips the deploy with a notice.

### 5. First deploys

1. Merge anything into `develop`, or run **Actions > Deploy > Run workflow** on `develop`.
2. The run shows CI, Security, then **Build, scan and deploy (dev)**. The deploy step waits for
   Lightsail (about 5 to 10 minutes).
3. Open `<DEV_URL>/health`: it answers `{"success":true,"data":{"status":"ok","env":"production","deployment":"dev",...}}`.
   `env` is the code mode (`NODE_ENV`, `production` on both services); `deployment` names the environment.
4. When dev works, release to prod: bump the version, merge the release PR `develop` → `main`,
   then push the tag `vX.Y.Z` on `main` ([BRANCHING_STRATEGY.md](BRANCHING_STRATEGY.md#release-workflow)).
   The tag runs **Build, scan and deploy (prod)** and then publishes the GitHub Release.

### 6. Point the integrations at the new addresses

| Where                                            | Dev (`DEV_URL`)                   | Prod (`PROD_URL`)                  |
| ------------------------------------------------ | --------------------------------- | ---------------------------------- |
| Razorpay dashboard > Webhooks (Test mode / Live) | `<DEV_URL>/api/payment/webhook`   | `<PROD_URL>/api/payment/webhook`   |
| HelloTick webhook                                | `<DEV_URL>/api/hellotick/webhook` | `<PROD_URL>/api/hellotick/webhook` |
| Apps and web app API base URL                    | `<DEV_URL>/api`                   | `<PROD_URL>/api`                   |

Razorpay events and secret: see the README (Razorpay webhook). Use the same
`RAZORPAY_WEBHOOK_SECRET` as in that service's settings.

## Email: Amazon SES

Lightsail blocks outgoing SMTP connections (ports 587 and 465 time out), so the deployed app sends
email through **Amazon SES over HTTPS** (`EMAIL_DELIVERY=ses`). Email content is unchanged; only
the route differs. SES costs about $0.10 per 1,000 emails, billed per email sent (no monthly fee).

### 1. Verify the sender (SES console, region Mumbai)

1. AWS console, region **Asia Pacific (Mumbai)** > search **Amazon Simple Email Service** >
   **Identities** > **Create identity**.
2. Either:
   - **Domain** (recommended): enter the domain (for example `turfbuddie.com`), keep **Easy
     DKIM** (RSA 2048) on, **Create identity**. SES shows 3 **CNAME** records: add them where the
     domain's DNS is managed. The identity becomes **Verified** within minutes to hours. Emails can
     then come from any address at the domain, such as `noreply@turfbuddie.com`.
   - **Email address**: enter one address, **Create identity**, then click the link SES emails to
     it. Simpler, but mail sent from a Gmail address through SES is more likely to land in spam.

### 2. Request production access

New accounts are in the SES **sandbox**: they can send only to verified addresses, 200 a day.
SES > **Account dashboard** > **Request production access**: mail type **Transactional**, website
URL, and a short description (booking confirmations, split-payment invitations, coach application
emails; recipients are the app's users; bounces and complaints are handled). AWS usually answers
within a day. Until then, verify the addresses you test with (step 1, **Email address**).

### 3. Create the sending user (CloudFormation)

1. CloudFormation (Mumbai) > **Create stack** > **With new resources** > **Upload a template
   file** > `infra/ses-sender.yml`.
2. Stack name `turfbuddie-ses-sender`; parameter `SenderIdentity` = the identity exactly as SES
   lists it (`turfbuddie.com`, or the email address).
3. Next, Next, tick the IAM acknowledgement, **Submit**, wait for **CREATE_COMPLETE**.
4. IAM > **Users** > `turfbuddie-ses-sender` > **Security credentials** > **Create access key** >
   use case **Application running outside AWS** > **Create access key**. Copy the **Access key**
   and **Secret access key** now: the secret is shown only once. Do not save them in a file.

The user can only send email from that identity: it cannot read, change or create anything else.

### 4. Lightsail settings

Lightsail > service > **Deployments** > **Modify your deployment**, then **Save and deploy**:

| Key                     | Value                                                                                              |
| ----------------------- | -------------------------------------------------------------------------------------------------- |
| `EMAIL_DELIVERY`        | `ses`                                                                                              |
| `EMAIL_FROM`            | the sender, e.g. `noreply@turfbuddie.com` (must be the verified address or at the verified domain) |
| `AWS_ACCESS_KEY_ID`     | access key from step 3                                                                             |
| `AWS_SECRET_ACCESS_KEY` | secret access key from step 3                                                                      |
| `SES_REGION`            | leave out (`ap-south-1` by default)                                                                |

`SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASSWORD` and `SMTP_FROM` are no longer used and can be
removed. In production the app refuses to start with `EMAIL_DELIVERY=ses` and a missing key or
sender. To rotate the key: create a second access key, update Lightsail, then delete the old one.

### Check

Submit a coach application (or any flow that emails) and look for the email. Errors appear in
Lightsail > **Logs** (`Coach email could not be sent`); common ones: `Email address is not
verified` (sandbox: verify the recipient, or wait for production access) and `not authorized to
perform: ses:SendEmail` (`EMAIL_FROM` is not at the identity given to the stack).

## Day-to-day

| Task                           | How                                                                                                                                                                       |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Deploy dev                     | Merge into `develop`. Nothing else.                                                                                                                                       |
| Deploy prod                    | Release PR `develop` → `main`, then push the tag `vX.Y.Z` on `main` (an administrator).                                                                                   |
| Redeploy without a code change | Actions > Deploy > Run workflow: branch `develop` (dev) or a tag (prod).                                                                                                  |
| Change a setting or secret     | Lightsail > service > **Deployments** > **Modify your deployment** > edit the variable > **Save and deploy**. The next GitHub deploy keeps it.                            |
| Roll back                      | Prod: Actions > Deploy > Run workflow on the last good tag. Or Lightsail > service > **Deployments** > **Deployment history** > pick a version > **Modify and redeploy**. |
| Read logs                      | Lightsail > service > **Logs** (JSON lines; `"level":50` are errors).                                                                                                     |
| Watch memory / CPU             | Lightsail > service > **Metrics**.                                                                                                                                        |
| Custom domain (optional)       | Lightsail > service > **Custom domains** > create a certificate, add the DNS record it shows, then attach it. Update `DEV_URL` / `PROD_URL` and the webhooks.             |

## When a deploy fails

| Message in the workflow                                   | Fix                                                                                                                                                                                                                                                                                       |
| --------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Deploy skipped` / `Prod not set up`                      | Set the repository variables (step 4). A tag never skips: it fails until prod is set up.                                                                                                                                                                                                  |
| `Not authorized to perform sts:AssumeRoleWithWebIdentity` | The role ARN variable is wrong, the run is not on `develop` / a `v*` tag, or GitHub's subject does not match the role. CloudTrail > Event history > `AssumeRoleWithWebIdentity` shows the subject GitHub sent (`userName`); it must match a `sub` value in the role's trust relationship. |
| `not authorized to perform: lightsail:...`                | The service lacks the tag `turfbuddie-env` = `dev` / `prod` (Lightsail > service > Tags).                                                                                                                                                                                                 |
| `No deployment yet`                                       | Create the first (placeholder) deployment with the settings (step 2).                                                                                                                                                                                                                     |
| `Service busy`                                            | Someone is deploying from the console; wait until the service is Running and re-run.                                                                                                                                                                                                      |
| `Deployment failed`                                       | The container did not answer `/health`. Lightsail > service > **Logs**: usually a missing or wrong setting (`Invalid environment configuration`). Fix it, re-run.                                                                                                                         |
| `Report and gate (image)` fails                           | A HIGH/CRITICAL vulnerability in the image. The job summary names the package and fixed version; see [VULNERABILITY_MANAGEMENT.md](VULNERABILITY_MANAGEMENT.md).                                                                                                                          |

## Notes and limits

- **One node per environment.** A restart or deploy has no downtime (Lightsail starts the new
  container first), but a crash means a short outage until Lightsail restarts it.
- **Both roles can read both services' settings.** AWS has no per-service permission for the
  Lightsail read actions. Anyone who can push to `develop` or create a `v*` tag can, through a workflow,
  read either environment's secrets. Keep write access to the repository to the team, and use
  this AWS account for TurfBuddie only. Branch protection (GitHub Pro / Team) narrows this.
- **The npm job scripts** (`npm run payments:jobs` and so on) still work for one-off runs on a
  laptop; the server runs the same jobs on its own schedule
  (`JOBS_*_INTERVAL_MINUTES`, `0` turns one off).
- The Vercel setup that came before this is kept on the `vercel-deployment` branch.
