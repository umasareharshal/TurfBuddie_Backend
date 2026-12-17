/**
 * Seeds (or removes) the fake dataset in the DEV Firebase project, using the production
 * collection names. Settings come from .env.test (NODE_ENV=test).
 *
 *   npm run db:seed:dev    write / reset the fake documents
 *   npm run db:clean:dev   delete exactly those fake documents (nothing else)
 *
 * Refuses to run unless the service account belongs to TEST_FIREBASE_PROJECT_ID and that
 * project is not production.
 */
/* eslint-disable no-console */
import { config } from '#src/config/index.js';
import { getFirebaseProjectId } from '#src/infrastructure/firebase.js';

import { cleanDataset, seedDataset } from '../tests/fixtures/firestore-fixtures.js';
import { assertSafeTestProject } from '../tests/integration/support/safety.js';

async function main() {
  const clean = process.argv.includes('--clean');

  const projectId = getFirebaseProjectId();
  assertSafeTestProject({ projectId, expectedProjectId: config.test.firebaseProjectId });

  const paths = clean ? await cleanDataset() : await seedDataset();
  console.log(`${clean ? 'Deleted' : 'Seeded'} ${paths.length} fake documents in ${projectId}:`);
  for (const p of paths) console.log(`  ${p}`);
  process.exit(0);
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
