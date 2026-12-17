# CI/CD workflow

GitHub Actions runs every quality and security check on pull requests and on `develop` and
`main`, deploys `develop` to staging and version tags on `main` to production (Vercel), and
publishes releases. PR workflows never deploy.

## Overview

```text
feature branch ── push ──► Pull request to develop   (hotfix/* and the release PR: to main)
                              │
          ┌───────────────────┼─────────────────────────┐
          ▼                   ▼                         ▼
   CI                    Security                  (code owner review)
   Lint and format       SAST (Semgrep)
   Unit tests (22, 24)   Dependencies and licenses
   (Integration: local)  Secrets (Gitleaks)
          └───────────────────┴──────────┬──────────────┘
                                         ▼
                 all checks green + conversations resolved (+ approval)
                                         ▼
                 squash merge to develop ──► Deploy staging: CI + Security ──► deploy STAGING (Vercel Preview)
                                         ▼
                 release PR develop → main (merge commit) ──► CI + Security run on main
                                         ▼
                 tag vX.Y.Z ──► Release: verify ──► deploy PRODUCTION (Vercel) ──► GitHub Release
```

## Workflows

| File                                   | Trigger                                                                                          | Jobs (check names)                                                                 | Permissions                                                 |
| -------------------------------------- | ------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| `.github/workflows/ci.yml`             | PR, push to `main`, manual; on `develop` called by Deploy staging                                | Lint and format · Unit tests (Node 22/24) · Integration tests (manual runs only)   | read                                                        |
| `.github/workflows/security.yml`       | PR, push to `main`, Mondays 08:00 IST (on `main`), manual; on `develop` called by Deploy staging | SAST (Semgrep) · Dependencies and licenses (Trivy, npm audit) · Secrets (Gitleaks) | read (+ `security-events: write` for optional SARIF upload) |
| `.github/workflows/deploy-staging.yml` | Push to `develop`, manual                                                                        | CI · Security (reusable) · Deploy to staging (Vercel Preview)                      | read                                                        |
| `.github/workflows/release.yml`        | Tag `vX.Y.Z` pushed                                                                              | Verify release · Deploy to production (Vercel) · Publish GitHub Release            | read; deploy `actions: read`; publish `contents: write`     |
| `.github/dependabot.yml`               | Weekly                                                                                           | Update PRs for npm and GitHub Actions, into `develop`                              | -                                                           |

Supporting files:

| File                                  | Purpose                                                         |
| ------------------------------------- | --------------------------------------------------------------- |
| `.github/scripts/security-report.mjs` | Turns scanner JSON into a summary table, annotations, pass/fail |
| `.github/scripts/vercel-deploy.sh`    | Pull settings, build and deploy with the pinned Vercel CLI      |
| `.github/scripts/health-check.sh`     | Waits for `GET /health` to answer 200 after a deploy            |
| `vercel.json`                         | Vercel function, region, rewrites; Git deployments off          |
| `trivy.yaml`, `.trivyignore`          | Trivy scanners, skipped paths, license policy, exceptions       |
| `.semgrepignore`                      | Paths Semgrep skips (tests, docs, Postman)                      |
| `.gitleaks.toml`, `.gitleaksignore`   | Gitleaks rules and false-positive fingerprints                  |
| `.github/CODEOWNERS`                  | Automatic review requests                                       |
| `.github/pull_request_template.md`    | PR description template                                         |
| `.github/rulesets/*.json`             | Branch and tag rules, ready to import                           |

### What each check does

- **Lint and format:** `npm ci --ignore-scripts`, `npm run format:check`, `npm run lint`.
- **Unit tests:** loads the Express app with every route (the build check for a JavaScript
  service with no compile step), then `npm test`, on Node 22 and Node 24.
- **Integration tests:** `npm run test:integration` against the **DEV** Firebase project. **Not
  run on PRs or pushes** (a run took ~17 minutes in CI): developers run them locally before
  opening a PR that changes Firestore access or API behaviour. In CI only on a manual run
  (Actions > CI > Run workflow), after the fast checks pass, one run at a time (shared database). The test guard
  refuses any project other than `TEST_FIREBASE_PROJECT_ID` and always refuses production.
- **SAST:** Semgrep rule packs `p/javascript`, `p/nodejs`, `p/expressjs`, `p/owasp-top-ten`,
  `p/jwt`. Runs in the official image, pinned by digest, with metrics off.
- **Dependencies and licenses:** Trivy (CVEs in `package-lock.json`, license policy, Dockerfile
  and IaC misconfigurations once they exist) and `npm audit`.
- **Secrets:** Gitleaks over the **full git history** with values redacted.

### Where results appear

On a private repository without GitHub Advanced Security, GitHub's Security tab cannot show
third-party results, so every scan reports in three places:

1. **Job summary**: open the check, then **Summary**: a table per scanner with severity,
   file and line, rule, finding and how to fix it.
2. **Annotations**: errors and warnings inline on the PR's **Files changed** tab and in the check.
3. **Artifacts**: full JSON/SARIF reports on the run page (kept 30 days; Gitleaks 7 days).

If the repository becomes public or gets GitHub Advanced Security, set the variable
`CODE_SCANNING_ENABLED=true`: the SARIF reports are then also uploaded to **Security > Code
scanning**, with alert tracking. CodeQL can be added at that point too.

## Repository setup (administrators)

Settings marked **manual** cannot be stored in the repository and must be set on GitHub.

### 1. Secrets and variables (manual)

**Settings > Secrets and variables > Actions**

| Name                           | Kind     | Value                                                                     |
| ------------------------------ | -------- | ------------------------------------------------------------------------- |
| `FIREBASE_DEV_SERVICE_ACCOUNT` | Secret   | JSON key of a **CI-only** service account in `turfbuddie-dev` (see below) |
| `SECURITY_FAIL_SEVERITY`       | Variable | Optional. `HIGH` (default), `CRITICAL`, `MEDIUM` or `LOW`                 |
| `TEST_FIREBASE_PROJECT_ID`     | Variable | Optional. Default `turfbuddie-dev`                                        |
| `FIREBASE_DEV_STORAGE_BUCKET`  | Variable | Optional. Default `turfbuddie-dev.firebasestorage.app`                    |
| `CODE_SCANNING_ENABLED`        | Variable | Optional. `true` only with code scanning available                        |
| `VERCEL_TOKEN`                 | Secret   | Vercel → Account Settings → Tokens; scope: your account, with an expiry   |
| `VERCEL_ORG_ID`                | Secret   | `orgId` from `.vercel/project.json` (after `vercel link`)                 |
| `VERCEL_PROJECT_ID`            | Secret   | `projectId` from `.vercel/project.json`                                   |
| `VERCEL_STAGING_ALIAS`         | Variable | Optional. Fixed staging host, e.g. `turfbuddie-api-staging.vercel.app`    |
| `VERCEL_PRODUCTION_URL`        | Variable | Optional. Production host for the health check, e.g. `api.turfbuddie.com` |

Also add `FIREBASE_DEV_SERVICE_ACCOUNT` under **Settings > Secrets and variables > Dependabot**,
otherwise integration tests fail on Dependabot PRs (they do not receive Actions secrets).

Creating the CI service account (Google Cloud console, project `turfbuddie-dev`):

1. IAM & Admin > Service accounts > Create: name `github-ci`.
2. Roles: **Cloud Datastore User**, **Firebase Authentication Admin**, **Storage Object Admin**.
3. Keys > Add key > JSON. Paste the whole file content as the secret value, then delete the
   downloaded file.
4. To revoke CI access later, delete the key; no other key is affected.

### 2. General settings (manual)

**Settings > General > Pull Requests**

- Allow squash merging: **on**, default message "Pull request title and description" (work
  branches and hotfixes).
- Allow merge commits: **on**, default message "Pull request title" (only for release PRs
  `develop` → `main` and back-merges `main` → `develop`; see
  [BRANCHING_STRATEGY.md](BRANCHING_STRATEGY.md#merge-methods)).
- Allow rebase merging: **off**.
- Always suggest updating pull request branches: **on**.
- Automatically delete head branches: **on**.

**Settings > Code security**

- Dependency graph: **on**. Dependabot alerts: **on**. Dependabot security updates: **on**.
- Private vulnerability reporting: **on** (enables "Report a vulnerability" in the Security tab).
- Grouped security updates: **on**.

**Settings > Actions > General**

- Actions permissions: allow actions created by GitHub and **select non-GitHub actions**; the
  workflows only use `actions/*` and `github/codeql-action`.
- Workflow permissions: **Read repository contents** (default token read-only).
- Allow GitHub Actions to create and approve pull requests: **off**.
- Fork pull request workflows: require approval for all outside collaborators.

### 3. Default branch (manual)

Keep **`main`** as the default branch (**Settings > General > Default branch**). Scheduled scans
run on the default branch, so production code is scanned weekly, and Dependabot security PRs
target it. Because new PRs are proposed against the default branch, set the base to `develop`
when opening a feature PR.

### 4. Branch and tag protection (manual)

Only **`main`** is protected by a ruleset. `develop` is protected by team rules (PRs only, green
checks, no force pushes) and by the same checks running on every PR into it.

**Current state:** on a free personal account, GitHub does **not enforce** rulesets or branch
protection on private repositories, not even on `main`. Checks run and show red, but GitHub still
lets a PR be merged and allows direct pushes. Until the plan changes, the rules are a team
agreement: no direct pushes, no merging with a red or missing check.

To enforce them, upgrade to GitHub Pro (or move the repository to an organization on GitHub
Team), then import the prepared rulesets:

**Settings > Rules > Rulesets > New ruleset > Import a ruleset**, choose
`.github/rulesets/main-branch.json`, then `.github/rulesets/release-tags.json`. Or with the CLI:

```bash
gh api -X POST repos/umasareharshal/TurfBuddie_Backend/rulesets --input .github/rulesets/main-branch.json
gh api -X POST repos/umasareharshal/TurfBuddie_Backend/rulesets --input .github/rulesets/release-tags.json
```

`main-branch.json` enforces on `main`:

| Rule                                       | Setting                                                                                                                                                                      |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Require a pull request                     | Yes; squash (hotfixes) or merge commit (release PRs from `develop`)                                                                                                          |
| Required approvals                         | **0 while there is one maintainer**; set to **1** and turn on "Require review from Code Owners" and "Require approval of the most recent push" when a second developer joins |
| Dismiss stale approvals on new commits     | Yes                                                                                                                                                                          |
| Require conversation resolution            | Yes                                                                                                                                                                          |
| Required status checks (branch up to date) | All 6 checks listed in [PULL_REQUEST_GUIDELINES.md](PULL_REQUEST_GUIDELINES.md#required-checks)                                                                              |
| Block force pushes                         | Yes                                                                                                                                                                          |
| Block deletion                             | Yes                                                                                                                                                                          |
| Require linear history                     | No: release PRs need merge commits                                                                                                                                           |
| Bypass list                                | **Empty**: administrators follow the same rules                                                                                                                              |

`release-tags.json` lets only repository administrators create, move or delete `v*` tags.

Why 0 approvals for now: GitHub never counts the author's own approval, so with one maintainer a
required approval would block every PR. Do not work around that with a bypass entry: a bypass
also skips the required checks.

## Running the checks locally

```bash
npm run format:check && npm run lint && npm test
npm run test:integration          # needs .env.test and secrets/firebase-dev.json

# Security scanners (optional; install from their GitHub releases or use Docker)
trivy fs --config trivy.yaml .
gitleaks git --redact --config .gitleaks.toml .
docker run --rm -v "$PWD:/src" -w /src semgrep/semgrep semgrep scan \
  --config p/javascript --config p/nodejs --config p/expressjs --config p/owasp-top-ten --config p/jwt

# Same gate as CI, from a JSON report
trivy fs --config trivy.yaml --quiet --format json --output trivy.json .
node .github/scripts/security-report.mjs trivy trivy.json
```

## Updating tools

Dependabot updates the pinned Actions. The scanners are pinned in `security.yml` (`env:` block)
and are updated by hand, monthly:

1. Pick a release that is at least a week old (newer releases have caused supply-chain incidents).
2. **Trivy / Gitleaks:** download `..._checksums.txt` from the release page, take the line for
   the Linux x64 archive, update `TRIVY_VERSION`/`TRIVY_SHA256` or
   `GITLEAKS_VERSION`/`GITLEAKS_SHA256`.
3. **Semgrep:** `docker buildx imagetools inspect semgrep/semgrep:<version>` shows the digest;
   update `SEMGREP_IMAGE` to `semgrep/semgrep:<version>@sha256:<digest>`.
4. **Vercel CLI:** `npm view vercel time --json` lists release dates; set `VERCEL_CLI_VERSION`
   in both `deploy-staging.yml` and `release.yml`.
5. Open a PR titled `ci(security): update scanners`. The Security checks in that PR prove the new
   versions work.

To pin a new Action: `git ls-remote https://github.com/<owner>/<action> refs/tags/<tag>` gives the
commit SHA; write `uses: <owner>/<action>@<sha> # <tag>`.

## Releases

See [BRANCHING_STRATEGY.md](BRANCHING_STRATEGY.md#release-workflow). The `Release` workflow:

1. Checks the tag equals `v` + `package.json` version and that the commit is on `main`.
2. Runs lint and unit tests on the tagged commit.
3. Publishes a GitHub Release with notes generated from merged PRs (`-rc` tags become pre-releases).

## Deployment (Vercel)

Hosting is Vercel (Hobby plan); setup and environment variables are in
[deploy-vercel.md](deploy-vercel.md). GitHub Actions deploys with the Vercel CLI (pinned in the
workflows as `VERCEL_CLI_VERSION`); Vercel's own Git deployments are off in `vercel.json`, so
nothing deploys without green checks.

| What              | When                                   | Gate                                                                                                                          |
| ----------------- | -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Staging (Preview) | Every push to `develop`, or manual run | CI and Security pass in the same run (`deploy-staging.yml`)                                                                   |
| Production        | Tag `vX.Y.Z` on `main`                 | Tag matches `package.json`, on `main`, lint + tests, and CI and Security passed on the tagged commit (waits up to 20 minutes) |
| Nothing           | PRs, work branches, `-rc` tags         | Pre-release tags publish a GitHub pre-release only                                                                            |

Each deploy runs `vercel pull` (settings and that environment's variables), `vercel build`,
`vercel deploy --prebuilt`, then a health check of `/health`. Staging is re-pointed to
`VERCEL_STAGING_ALIAS` when it is set. The run summary shows the deployment URL.

- Until the three `VERCEL_*` secrets exist, the staging deploy is skipped with a notice and a
  release fails at its deploy step (the GitHub Release is then not published).
- The GitHub Release is published only after production is deployed and healthy.
- Rollback: Vercel → Deployments → **Instant Rollback** to the previous production deployment,
  then fix forward with a new release.
- Production secrets live only in Vercel's encrypted environment variables, never in GitHub or
  the repository. GitHub holds only the deploy token.
- A protected GitHub environment `production` with manual approval needs a paid plan for private
  repositories; until then the tag is the approval. With a paid plan, add `environment: production`
  to the deploy job in `release.yml` and move the `VERCEL_*` secrets into that environment.
- Vercel token: give it an expiry, rotate it before it expires (update `VERCEL_TOKEN`), and
  revoke it at once if it leaks.

## Validating this setup

After the first push of these workflows:

1. Open a PR into `develop` and confirm the 6 checks appear and pass (Integration shows as skipped;
   run it by hand once to confirm the secret works).
2. **Lint gate:** push a commit with `var x = 1` in a source file: "Lint and format" fails.
3. **Secret gate:** in a throwaway branch, commit a fake AWS key (for example
   `AKIA` followed by 16 uppercase letters or digits) in a `.js` file: "Secrets (Gitleaks)" fails with
   the file and line. Delete the branch afterwards (the fake key stays in that branch's history only).
4. **Dependency gate:** in a throwaway branch, `npm install lodash@4.17.15` (known HIGH CVEs):
   "Dependencies and licenses" fails and the summary names the fixed version.
5. **SAST gate:** in a throwaway branch, add `app.get('/x', (req, res) => res.send(eval(req.query.q)))`:
   "SAST (Semgrep)" reports it.
6. **Schedule:** Actions > Security > Run workflow (manual run) on `main` passes.
7. **Staging:** merge to `develop`: Deploy staging runs CI, Security, then deploys; open the URL in
   the summary and check `/health`.
8. **Release:** open the release PR `develop` → `main`, merge with a merge commit, tag `v0.1.0`:
   the production deploy runs, then the GitHub Release is published.

## Adding a new developer

Administrator:

1. **Settings > Collaborators > Add people**, role **Write** (never Admin).
2. Add them to `.github/CODEOWNERS` for the areas they will review, in a PR.
3. Once they are active, raise required approvals to 1 in the `main` ruleset (with enforcement
   available) and turn on code-owner review.
4. Give DEV-only access: a DEV Firebase service account key through a secure channel (never chat
   or email), the DEV Web API key. No production keys.
5. Revoke all of the above when they leave, and rotate any secret they had.

Developer, first day:

1. Read [BRANCHING_STRATEGY.md](BRANCHING_STRATEGY.md), [PULL_REQUEST_GUIDELINES.md](PULL_REQUEST_GUIDELINES.md),
   [SECURITY_POLICY.md](SECURITY_POLICY.md).
2. Install Node 22 (`nvm use`), `npm ci`, set up `.env.development` / `.env.test` from
   `.env.example` and the DEV key in `secrets/` (see README "Getting started").
3. Run `npm run lint && npm test && npm run test:integration`.
4. First PR: a small change (for example, a docs fix) on `docs/<desc>` into `develop`, to see the whole flow.
