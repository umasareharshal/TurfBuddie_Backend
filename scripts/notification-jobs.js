/**
 * Reminder pushes. Run every 5 minutes (the deployed server runs it itself:
 * src/modules/jobs/scheduler.js; this script is for one-off runs): split payment
 * deadlines, games, Fill My Squad outcome reports and tournaments. See
 * src/modules/notifications/reminder-jobs.js and docs/push-notifications.md.
 *
 *   npm run notifications:jobs                       DEV (.env.development)
 *   NODE_ENV=production npm run notifications:jobs   production (only with approval)
 */
/* eslint-disable no-console */
import { config } from '#src/config/index.js';
import { logger } from '#src/core/logger.js';
import { getFirebaseProjectId } from '#src/infrastructure/firebase.js';
import { reminderJobs } from '#src/modules/notifications/reminder-jobs.js';

async function main() {
  console.log(`[notification-jobs] env=${config.env} project=${getFirebaseProjectId()}`);
  const r = await reminderJobs.runDue({ log: logger });
  console.log(
    `Reminders pushed: ${r.splitPayment} split payment, ${r.booking} game, ` +
      `${r.squadReport} squad report, ${r.tournament} tournament. ${r.errors} error(s).`,
  );
}

main().then(
  () => process.exit(0),
  (err) => {
    console.error(err);
    process.exit(1);
  },
);
