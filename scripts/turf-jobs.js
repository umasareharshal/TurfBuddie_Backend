/**
 * Turf slot booking housekeeping. Run every 5 minutes (the deployed server runs it itself:
 * src/modules/jobs/scheduler.js; this script is for one-off runs):
 *   - marks unpaid slot bookings whose hold ran out expired (the place is already free:
 *     holds stop counting at holdExpiresAt) and removes their mirror in Turfs.timeSlots
 *   - completes confirmed bookings nobody marked TURF_BOOKING_AUTO_COMPLETE_HOURS after the end
 *
 * Missed webhooks (payments captured but not reported), expiring unpaid payments and refund
 * retries / status checks are the payments job's: run `npm run payments:jobs` as well.
 *
 *   npm run turf:jobs                       DEV (.env.development)
 *   NODE_ENV=production npm run turf:jobs   production (only with approval)
 */
/* eslint-disable no-console */
import { config } from '#src/config/index.js';
import { logger } from '#src/core/logger.js';
import { getFirebaseProjectId } from '#src/infrastructure/firebase.js';
import '#src/modules/payment-purposes.js';
import { turfBookingsService } from '#src/modules/turf-bookings/turf-bookings.service.js';

async function main() {
  console.log(`[turf-jobs] env=${config.env} project=${getFirebaseProjectId()}`);
  const r = await turfBookingsService.runDueJobs({ log: logger });
  console.log(
    `Turf slot bookings: expired ${r.expired} unpaid hold(s); completed ${r.completed} booking(s).`,
  );
}

main().then(
  () => process.exit(0),
  (err) => {
    console.error(err);
    process.exit(1);
  },
);
