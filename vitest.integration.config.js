import { defineConfig } from 'vitest/config';

// Integration tests: run against the DEV Firebase project configured in .env.test,
// using the same collection names as production.
export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/integration/**/*.test.js'],
    globalSetup: ['tests/integration/support/global-setup.js'],
    fileParallelism: false,
    // Every request goes to the DEV Firestore over the network: CI runs about 10x slower than a
    // local run (the group slot test takes ~3 s locally, over 30 s in CI). The limits only catch
    // hangs, so they are generous.
    testTimeout: 120_000,
    hookTimeout: 180_000,
    // The plan tests buy plans in the app (the default 'coach' refuses it).
    env: { COACHING_PLAN_PURCHASE: 'app' },
  },
});
