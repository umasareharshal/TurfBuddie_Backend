# Security policy

The rules every developer follows on this repository. How to report a vulnerability is in
[.github/SECURITY.md](../.github/SECURITY.md); how findings are handled is in
[VULNERABILITY_MANAGEMENT.md](VULNERABILITY_MANAGEMENT.md).

## 1. Least privilege

| Where                 | Rule                                                                                                                                                                                                                        |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GitHub access         | Developers get **Write**, not Admin. Admin is for the repository owner only.                                                                                                                                                |
| CI token              | Every workflow starts with `permissions: contents: read`; a job asks for more only when it needs it (the release job gets `contents: write`).                                                                               |
| Firebase (CI)         | CI uses its own service account in the **DEV** project only, with the roles the tests need (Cloud Datastore User, Firebase Authentication Admin, Storage Object Admin). Never a production key, never an Owner/Editor role. |
| Firebase (production) | Developers work with the read-only production key at most. Writes to production happen only through the deployed backend or with explicit approval.                                                                         |
| Application roles     | Roles come from Firebase custom claims (`admin`, `role: owner`), set only by the Admin SDK. Admin routes check revocation.                                                                                                  |
| Partner API           | Each partner gets its own v1 API key; only hashes are stored (`V1_API_KEYS`), so a key can be revoked alone.                                                                                                                |

## 2. Secrets

**Never** commit, paste or log a secret: no keys in code, tests, fixtures, Postman files, PR
descriptions, issues or chat.

| Secret                                                            | Local development                        | CI                                       | Production and staging (Vercel)                                                |
| ----------------------------------------------------------------- | ---------------------------------------- | ---------------------------------------- | ------------------------------------------------------------------------------ |
| Firebase service account (`FIREBASE_SERVICE_ACCOUNT_KEY/_PATH`)   | `secrets/*.json` (git-ignored)           | `FIREBASE_DEV_SERVICE_ACCOUNT` secret    | Vercel environment variables                                                   |
| `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET`                  | `.env.development` (test-mode keys)      | Not needed (tests fake Razorpay)         | Vercel environment variables                                                   |
| `OTP_HMAC_SECRET`                                                 | `.env.*`                                 | Random per run                           | Vercel environment variables                                                   |
| `WEBHOOK_SECRET`, `HELLOTICK_WEBHOOK_SECRET`, `HELLOTICK_API_KEY` | `.env.*`                                 | Not needed                               | Vercel environment variables                                                   |
| `SMTP_PASSWORD`                                                   | `.env.development` (Ethereal test inbox) | Not needed                               | Vercel environment variables                                                   |
| `CRON_SECRET` (scheduled job endpoints)                           | `.env.*` (optional)                      | Fixed test value in `vitest.config.js`   | Vercel environment variables (different per environment); cron-job.org headers |
| `VERCEL_TOKEN` (deploy access)                                    | Not needed                               | `VERCEL_TOKEN` secret (deploy jobs only) | -                                                                              |

- **Vercel environment variables** are encrypted and scoped per environment: Production holds the
  live values, Preview (staging) the DEV project and Razorpay test keys. They are never copied into
  GitHub; deploy jobs read them with `vercel pull` on the runner only.
- `.env.*` (except `.env.example`) and `secrets/` are git-ignored. `.env.example` contains
  names and safe defaults only.
- CI secrets live in **Settings > Secrets and variables > Actions** (and **Dependabot** for
  Dependabot PRs). They are masked in logs; values generated during a run are masked with
  `::add-mask::`.
- Workflows pass secrets and untrusted values (PR titles, branch names) through `env:`, never by
  inlining `${{ }}` into shell scripts.
- `FIREBASE_WEB_API_KEY` is a public identifier, not a secret, but still stays out of git.
- **Rotation:** rotate a secret immediately when it may have leaked, when someone with access
  leaves, and at least yearly for production keys.
- A leaked secret is an incident even if the commit is deleted:
  [VULNERABILITY_MANAGEMENT.md](VULNERABILITY_MANAGEMENT.md#leaked-secret-runbook).

## 3. Logging

- The logger redacts `authorization` and `cookie` headers, passwords, OTPs, tokens and signatures
  (`src/core/logger.js`). Add new sensitive field names to `REDACT_PATHS`.
- Never log request bodies, ID tokens or full phone numbers. Log ids (`uid`, `orderId`), not people.
- CI logs are visible to everyone with read access: never `echo`, `cat` or `env` a secret.

## 4. CI/CD supply chain

- **Pinned Actions:** every third-party Action is referenced by its full commit SHA with the
  version as a comment: `uses: actions/checkout@<40-char sha> # v7.0.1`. Tags can be moved;
  hashes cannot. Dependabot proposes updates.
- **Pinned scanners:** Trivy and Gitleaks are downloaded at exact versions and checked against
  SHA-256 checksums; Semgrep runs from an image pinned by digest. To update, see
  [CI_CD_WORKFLOW.md](CI_CD_WORKFLOW.md#updating-tools).
- **Installs:** CI runs `npm ci --ignore-scripts`, so dependency install scripts never run.
- **PRs never deploy** and never get production credentials. Production deploys only from
  version tags on `main`, after CI and Security passed on the tagged commit; staging deploys from
  `develop` after the same checks. The tag is the approval until a paid plan allows a protected
  `production` environment. See [CI_CD_WORKFLOW.md](CI_CD_WORKFLOW.md#deployment-vercel).

## 5. Dependencies

- `package-lock.json` is committed and is the source of truth; use `npm ci`, not `npm install`,
  in CI and scripts.
- Before adding a dependency ask: is it maintained (recent releases, more than one maintainer)?
  Is it widely used? Can Node or an existing package do it? Fewer dependencies, smaller attack surface.
- Known vulnerabilities at or above HIGH block merging (Trivy, npm audit).

### License policy

| Category               | Examples                                  | Policy                                                       |
| ---------------------- | ----------------------------------------- | ------------------------------------------------------------ |
| Permissive / notice    | MIT, MIT-0, ISC, BSD, Apache-2.0, BlueOak | Allowed                                                      |
| Weak copyleft          | MPL-2.0, LGPL                             | Allowed with owner approval                                  |
| Strong copyleft        | GPL, AGPL, SSPL                           | **Blocked** (Trivy reports HIGH/CRITICAL)                    |
| Unknown / unclassified | Custom licenses                           | Warning: check it, then add it to `trivy.yaml` if acceptable |

## 6. Application security rules

These are the standards reviewers check (see the reviewer checklist in
[PULL_REQUEST_GUIDELINES.md](PULL_REQUEST_GUIDELINES.md#reviewer-checklist)):

- Authenticate with Bearer Firebase ID tokens; never trust a user id, role, price or points
  value sent by the client.
- Validate every input with Zod; write to Firestore only through repositories and write schemas.
- Verify every webhook (Razorpay signature, HMAC, HelloTick secret) before reading its body.
- Rate-limit login, payment and webhook endpoints.
- Return errors without stack traces or internal details.
- Tests and scripts never write to the production Firebase project (`turf-buddies`); the
  integration-test guard refuses it.
