import { defineConfig } from 'vitest/config';

// Unit tests: fast, offline, no Firebase access.
export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.js'],
    exclude: ['tests/integration/**', 'node_modules/**'],
    // Unit tests must not depend on a local .env.test (CI has none). Values set here win over
    // .env.test, because dotenv never overrides variables that are already set.
    env: {
      OTP_HMAC_SECRET: 'unit-tests-only-not-a-real-otp-hmac-secret',
      CRON_SECRET: 'unit-tests-only-cron-secret',
      // Unit tests check real delivery; the app default (log only) is tested explicitly.
      SPLIT_PAYMENT_DELIVERY: 'send',
      // The plan tests buy plans in the app; the 'coach' default is tested explicitly.
      COACHING_PLAN_PURCHASE: 'app',
    },
  },
});
