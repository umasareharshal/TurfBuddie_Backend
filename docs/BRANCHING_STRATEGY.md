# Branching strategy

Two long-lived branches and short-lived work branches:

- **`main`**: production. Only receives releases (from `develop`) and hotfixes. Every commit on
  `main` is releasable; versions are tags `vX.Y.Z` on `main`, and **pushing a tag deploys that
  version to prod** once CI and Security pass. Protected.
- **`develop`**: integration. All features and fixes land here first and are tested together
  Every push deploys to the **dev** environment on AWS ([deploy-aws.md](deploy-aws.md)).
- **Work branches** (`feature/*`, `bugfix/*`, `hotfix/*`, `chore/*`, ...): live for days, are
  merged by pull request, then deleted.

This is a light version of GitFlow: we keep `develop` for integration and a stable `main`, but
skip `release/*` branches (a release is a PR from `develop` to `main`), so there is only one
extra merge to manage.

```text
feature/a ──┐   feature/b ──┐
            ▼               ▼
develop ────●───────────────●──────────●────────────●───────►   (integration, staging)
                                        \ release PR  ▲ back-merge
                                         ▼            │
main    ─────────────────────────────────●──(v0.2.0)──●──●──(v0.2.1)──►   (production)
                                                         ▲
                                              hotfix/x ──┘
```

## Branches

| Branch                               | Purpose                             | Created from | PR into                      | Merge method | Lifetime  |
| ------------------------------------ | ----------------------------------- | ------------ | ---------------------------- | ------------ | --------- |
| `main`                               | Production. Protected.              | -            | -                            | -            | Permanent |
| `develop`                            | Integration of finished work        | `main`       | `main` (release PR)          | Merge commit | Permanent |
| `feature/<desc>`                     | New features                        | `develop`    | `develop`                    | Squash       | Days      |
| `bugfix/<desc>`                      | Non-urgent bug fixes                | `develop`    | `develop`                    | Squash       | Days      |
| `hotfix/<desc>`                      | Urgent production fixes             | `main`       | `main`, then back to develop | Squash       | Hours     |
| `chore/<desc>`                       | Tooling, dependencies, CI, releases | `develop`    | `develop`                    | Squash       | Days      |
| `docs/`, `refactor/`, `test/`, `ci/` | Changes of that kind only           | `develop`    | `develop`                    | Squash       | Days      |
| `dependabot/...`                     | Dependency updates (automatic)      | -            | `develop` (security: `main`) | Squash       | Days      |

Check the base branch when opening a PR: GitHub proposes `main` (the default branch), but
feature, bugfix and chore PRs must target `develop`.

### Naming rules

- Lowercase letters, digits and hyphens after the prefix: `feature/banner-delete-endpoint`.
- Put a ticket number first when there is one: `feature/tb-42-split-payment-reminders`.
- Describe the change, not the person: `feature/cart-aditya` becomes `feature/cart-checkout`.

### Creating and deleting branches

```bash
git switch develop
git pull --ff-only
git switch -c feature/banner-delete-endpoint
# ...commit...
git push -u origin feature/banner-delete-endpoint
# Open the PR with base: develop
```

- Branch from an up-to-date `develop` (`main` for hotfixes). Merge `develop` into your branch
  when it falls behind.
- Work branches are deleted automatically after merging. `main` and `develop` are never deleted.
- A branch with no activity for 30 days is closed or deleted after asking its author.

## Commit messages: Conventional Commits

Format: `type(scope): summary` in the imperative, lower case, no full stop.

| Type       | Use for                              | Version bump |
| ---------- | ------------------------------------ | ------------ |
| `feat`     | A new feature or endpoint            | minor        |
| `fix`      | A bug fix                            | patch        |
| `perf`     | Performance improvement              | patch        |
| `refactor` | Code change with no behaviour change | none         |
| `docs`     | Documentation only                   | none         |
| `test`     | Tests only                           | none         |
| `build`    | Dependencies, package scripts        | none         |
| `ci`       | Workflows, scanners                  | none         |
| `chore`    | Anything else (releases, merges)     | none         |
| `revert`   | Reverts an earlier commit            | depends      |

A breaking change adds `!` after the type and explains it in the body: `feat(auth)!: require App
Check tokens`. Breaking means an existing client (Android, web, partner API) must change.

```text
feat(banners): add admin delete endpoint
fix(payments): refund when the slot was taken during checkout
chore(release): v0.2.0
chore: merge main into develop
feat(v1)!: return slot times in ISO 8601
```

Use this format for the **PR title**, because squash merging turns it into the commit.

## Merge methods

- **Work branch → `develop` or hotfix → `main`: squash merge.** One PR becomes one commit, so
  history reads like a changelog and a change is reverted with one `git revert`.
- **`develop` → `main` (release) and `main` → `develop` (back-merge): merge commit.** Never
  squash these: squashing rewrites the commits, `main` and `develop` stop sharing history, and
  every later release conflicts.

Both methods are enabled in the repository settings; pick the right one in the merge button's
dropdown.

## Versioning: Semantic Versioning

Versions are `MAJOR.MINOR.PATCH` (`package.json` and git tags `vX.Y.Z` on `main`).

- **MAJOR**: a breaking change for clients (any `!` commit since the last release).
- **MINOR**: new features (`feat`).
- **PATCH**: fixes only (`fix`, `perf`), including hotfixes.
- Only `vX.Y.Z` tags deploy. Test release candidates on dev (`develop`) instead of `-rc` tags.
- While the version is `0.x`, breaking changes bump MINOR. Release `1.0.0` when production
  traffic moves to this backend (phase 7).

## Release workflow

```bash
# 1. Bump the version on develop (a normal PR into develop)
git switch develop && git pull --ff-only
git switch -c chore/release-v0.2.0
npm version minor --no-git-tag-version     # or patch / major
git commit -am "chore(release): v0.2.0"
git push -u origin chore/release-v0.2.0
#    PR chore/release-v0.2.0 -> develop, squash merge.

# 2. Release PR: develop -> main
#    Open a PR with head develop, base main, title "chore(release): v0.2.0".
#    Description: the list of changes since the last release. Merge with "Create a merge commit".

# 3. Tag the merge commit on main
git switch main && git pull --ff-only
git tag -a v0.2.0 -m "v0.2.0"
git push origin v0.2.0
```

Pushing the tag runs the **Deploy** workflow for prod: it checks the tag matches `package.json`
and is on `main`, runs CI and Security, deploys the image to the prod Lightsail service, and then
publishes a GitHub Release with notes generated from the merged PRs. Merging the release PR alone
does not deploy anything.

**Roll back:** Actions > Deploy > Run workflow, choose the last good tag under "Use workflow
from" > Tags, and run it. That version is redeployed to prod (its release already exists).

## Hotfix workflow

1. `git switch main && git pull --ff-only && git switch -c hotfix/refund-double-credit`
2. Fix, add a test that fails without the fix, bump the patch version
   (`npm version patch --no-git-tag-version`).
3. PR `hotfix/refund-double-credit` → **`main`**, title `fix(payments): ...`. All checks apply; ask
   for an expedited review. Squash merge.
4. Tag `main` (`v0.2.1`) as in step 3 of the release workflow: that deploys the fix to prod.
5. **Back-merge:** PR with head `main`, base `develop`, title `chore: merge main into develop`.
   Merge with "Create a merge commit". Without this the fix is lost in the next release.

Dependabot security PRs that target `main` follow the same back-merge step.

## End-to-end example

```text
git switch develop && git switch -c feature/banner-delete-endpoint
...code + tests...
git push -u origin feature/banner-delete-endpoint      # PR into develop, CI + security run
review → squash merge into develop                     # branch deleted automatically
chore/release-v0.3.0 → develop                         # version bump
PR develop → main "chore(release): v0.3.0"             # merge commit
git tag -a v0.3.0 && git push origin v0.3.0            # prod deploy, then GitHub Release
```
