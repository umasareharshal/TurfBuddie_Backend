<!-- Base: develop (features, fixes, chores). main only for hotfix/* and the release PR from develop. -->
<!-- Title: Conventional Commit, e.g. "feat(banners): add delete endpoint". It becomes the commit message. -->

## What and why

<!-- What changes, and the reason. Link the issue or ticket. -->

## How it was tested

<!-- Commands run, Postman requests, screenshots of results. -->

- [ ] `npm run lint` and `npm run format:check` pass
- [ ] `npm test` passes; new behaviour has unit tests
- [ ] `npm run test:integration` passes locally (when Firestore or API behaviour changed; CI does not run it)

## Checklist

- [ ] No secrets, keys or personal data in code, tests, logs or this description
- [ ] Inputs are validated (Zod); new endpoints have the right auth (`requireAuth`, `requireAdmin`, ...)
- [ ] No writes to the production Firebase project from tests or scripts
- [ ] README, Postman collection and API docs updated if the API changed
- [ ] Breaking change? Title has `!` and the description explains the migration
