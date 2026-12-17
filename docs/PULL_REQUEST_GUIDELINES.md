# Pull request guidelines

Every change reaches `develop` and `main` through a pull request. This page covers how to open one, what has to
pass, and how it is reviewed and merged. Branch names and commit types are in
[BRANCHING_STRATEGY.md](BRANCHING_STRATEGY.md).

## Before you open a PR

Run the same checks CI runs:

```bash
npm run format:check      # or: npm run format
npm run lint              # or: npm run lint:fix
npm test
npm run test:integration  # when Firestore access or API behaviour changed (uses DEV Firebase; not run in CI)
```

Optional security scans locally are described in [CI_CD_WORKFLOW.md](CI_CD_WORKFLOW.md#running-the-checks-locally).

## Opening the PR

- **Target (base branch):** `develop` for features, bugfixes, chores and docs. `main` only for
  `hotfix/*` branches and the release PR from `develop`. GitHub proposes `main` by default;
  change the base with **Edit** next to the PR title if needed.
- **Title:** a Conventional Commit, because it becomes the commit message:
  `feat(banners): add admin delete endpoint`. Reviewers check it before merging.
- **Description:** fill in the template: what and why, how it was tested, the checklist.
  Link the issue or ticket. Never paste secrets, tokens or customer data.
- **Size:** aim for under 400 changed lines. Split big work into steps that each keep `develop`
  working (for example: repository function, then service, then route).
- **Draft PRs** are welcome for early feedback. CI runs on drafts too.

## Required checks

A PR can be merged only when all of these are green:

| Check (as shown on the PR)                   | Workflow | What it does                           |
| -------------------------------------------- | -------- | -------------------------------------- |
| Lint and format                              | CI       | Prettier and ESLint                    |
| Unit tests (Node 22), Unit tests (Node 24)   | CI       | Build check (app loads) and `npm test` |
| SAST (Semgrep)                               | Security | Source code security rules             |
| Dependencies and licenses (Trivy, npm audit) | Security | Known CVEs, license policy, IaC config |
| Secrets (Gitleaks)                           | Security | Secrets anywhere in the git history    |

The same checks run on PRs into `develop` and into `main`. GitHub enforces them only on `main`
(once the plan allows enforcement); on `develop` they are a team rule.

Security checks fail on findings at or above the threshold (default **HIGH**). Leaked secrets
always fail. Lower findings appear as warnings.

### When a check fails

1. Open the failed check and read the **job summary**: a table with file, line, rule, severity
   and how to fix. Security findings also appear inline on the **Files changed** tab.
2. Fix the cause and push again. Checks rerun automatically.
3. A false positive or an accepted risk needs an exception with a reason and an expiry date,
   approved by the code owner. See [VULNERABILITY_MANAGEMENT.md](VULNERABILITY_MANAGEMENT.md#exceptions).
4. Never disable a check, lower the threshold or add `--no-verify` to get a PR through.

## Review

- Code owners ([.github/CODEOWNERS](../.github/CODEOWNERS)) are requested automatically.
- **At least one approval from someone other than the author.** GitHub does not count the
  author's own approval.
- While the owner is the only maintainer, the owner merges their own PRs after all checks pass
  and after a self-review against the checklist below. As soon as a second developer joins, every
  PR needs their approval, including the owner's.
- New commits after an approval need a fresh look at the new changes.
- All review conversations must be resolved before merging. The author replies, the reviewer
  resolves.

### Reviewer checklist

- Does it do what the description says, and is it tested (including the failure cases)?
- Auth: is every new endpoint behind the right middleware (`requireAuth`, `requireAdmin`, API
  key, webhook signature)? Can a user reach another user's data?
- Input: validated with Zod? Prices, amounts and points computed on the server, never trusted from
  the client?
- Data: Firestore access only through repositories; transactions where two writes must agree?
- Secrets and personal data: none in code, logs, errors or test fixtures?
- Errors: the right status code and error format for that route family?
- Docs: README, Postman and API reference updated for API changes?

Comment with intent: **must** (blocks merging), **should** (fix unless there is a reason), **nit**
(optional).

## Merging

| PR                                           | Merge button              |
| -------------------------------------------- | ------------------------- |
| Work branch → `develop`, `hotfix/*` → `main` | **Squash and merge**      |
| `develop` → `main` (release)                 | **Create a merge commit** |
| `main` → `develop` (back-merge)              | **Create a merge commit** |

- Check the final commit title and description before confirming.
- Work branches are deleted automatically; `develop` and `main` are kept.
- After merging, CI and the security scans run again on the target branch. If `develop` or
  `main` turns red, fixing it is the top priority: revert first, investigate second.
- After a hotfix or a Dependabot security PR into `main`, open the back-merge PR `main` →
  `develop` the same day.

## Dependabot PRs

Dependabot opens grouped update PRs into `develop` on Mondays, and security fixes into `main` as
soon as advisories appear (GitHub always targets the default branch for those).

- Patch and minor updates with green checks: review the changelog link and merge.
- Major updates: read the migration notes, run the app locally, treat it like a feature PR.
- Security updates: same day for critical, within the deadlines in
  [VULNERABILITY_MANAGEMENT.md](VULNERABILITY_MANAGEMENT.md#response-times).

## Example

```text
Title:  fix(payments): refund when the slot was taken during checkout

What and why
  Two players could pay for the same slot within the hold window; the second payment was kept
  without a booking. The confirm step now detects the taken slot and refunds automatically.
  Closes #37.

How it was tested
  - New unit test: confirm after slot taken -> refund created, booking not written
  - Integration test against DEV: api-payments "refunds when slot taken"
  - Postman: Payments > Verify with a second order for the same slot
```
