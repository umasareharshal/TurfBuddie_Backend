/**
 * Coaching housekeeping. Run every 15 minutes (the deployed server runs it itself:
 * src/modules/jobs/scheduler.js; this script is for one-off runs):
 *   trials  - releases times held for trials that were never paid (hold expired)
 *           - sends WhatsApp reminders to customer and coach before each trial
 *   plans   - releases seats / slots held for plans that were never paid
 *           - ends plans past their end date, sends renewal reminders (plan settings)
 *
 *   npm run coaching:jobs                       DEV (.env.development)
 *   NODE_ENV=production npm run coaching:jobs   production (only with approval)
 */
/* eslint-disable no-console */
import { config } from '#src/config/index.js';
import { logger } from '#src/core/logger.js';
import { getFirebaseProjectId } from '#src/infrastructure/firebase.js';
import { enrollmentsService } from '#src/modules/coaching/enrollments.service.js';
import { trialsService } from '#src/modules/coaching/trials.service.js';

async function main() {
  console.log(`[coaching-jobs] env=${config.env} project=${getFirebaseProjectId()}`);
  const trials = await trialsService.runDueJobs({ log: logger });
  console.log(
    `Trials: released ${trials.expired} unpaid hold(s); sent ${trials.reminded} reminder(s).`,
  );
  const plans = await enrollmentsService.runDueJobs({ log: logger });
  console.log(
    `Plans: released ${plans.holdsExpired} unpaid hold(s); ended ${plans.plansEnded} plan(s); ` +
      `sent ${plans.renewalReminders} renewal reminder(s).`,
  );
}

main().then(
  () => process.exit(0),
  (err) => {
    console.error(err);
    process.exit(1);
  },
);
