/**
 * Deletes coach ID files whose retention period has ended (30 days after the coach was
 * approved or rejected). The verification record (ID type, last 4, who verified it) stays.
 * Run it daily; once the API is deployed this becomes a scheduled job.
 *
 *   npm run coaching:purge-id-docs                 DEV (.env.development)
 *   npm run coaching:purge-id-docs -- --dry-run    only count what is due
 *   NODE_ENV=production npm run coaching:purge-id-docs   production (only with approval)
 */
/* eslint-disable no-console */
import { config } from '#src/config/index.js';
import { logger } from '#src/core/logger.js';
import { getFirebaseProjectId } from '#src/infrastructure/firebase.js';
import { coachesService } from '#src/modules/coaching/coaches.service.js';

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  const projectId = getFirebaseProjectId();
  console.log(`[purge-coach-id-docs] env=${config.env} project=${projectId} dryRun=${dryRun}`);
  const result = await coachesService.purgeExpiredIdDocuments({ dryRun, log: logger });
  console.log(
    dryRun
      ? `${result.due} ID file(s) are due for deletion.`
      : `Deleted ${result.deleted} of ${result.due} ID file(s) due for deletion.`,
  );
}

main().then(
  () => process.exit(0),
  (err) => {
    console.error(err);
    process.exit(1);
  },
);
