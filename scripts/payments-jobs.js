/**
 * Payments housekeeping. Run every 5 minutes (the deployed server runs it itself:
 * src/modules/jobs/scheduler.js; this script is for one-off runs):
 *   - expires unpaid payments (after asking the gateway, so a missed capture is not lost)
 *     and releases what they held
 *   - processes payments captured late
 *   - retries refunds that failed and checks pending ones with the gateway
 *
 *   npm run payments:jobs                       DEV (.env.development)
 *   NODE_ENV=production npm run payments:jobs   production (only with approval)
 */
/* eslint-disable no-console */
import { config } from '#src/config/index.js';
import { logger } from '#src/core/logger.js';
import { getFirebaseProjectId } from '#src/infrastructure/firebase.js';
import '#src/modules/payment-purposes.js';
import { reconcileService } from '#src/modules/payments/reconcile.service.js';

async function main() {
  console.log(`[payments-jobs] env=${config.env} project=${getFirebaseProjectId()}`);
  const r = await reconcileService.runDueJobs({ log: logger });
  console.log(
    `Payments: expired ${r.expired}, processed ${r.capturedLate} late capture(s), ` +
      `${r.waiting} awaiting capture, ${r.errors} error(s). ` +
      `Refunds: sent ${r.refundsSent}, checked ${r.refundsChecked}.`,
  );
}

main().then(
  () => process.exit(0),
  (err) => {
    console.error(err);
    process.exit(1);
  },
);
