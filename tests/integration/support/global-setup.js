/* eslint-disable no-console */
import { config } from '#src/config/index.js';
import { getFirebaseProjectId } from '#src/infrastructure/firebase.js';

import { assertSafeTestProject } from './safety.js';

/**
 * Runs once before all integration tests: refuses to start unless the credentials belong to
 * the DEV project. Tests write fake documents (fixed `test...` IDs) into the real collection
 * names; the seeded fake data stays in DEV on purpose. Scratch documents are deleted by the
 * tests that create them.
 */
export async function setup() {
  const projectId = getFirebaseProjectId();
  assertSafeTestProject({ projectId, expectedProjectId: config.test.firebaseProjectId });
  console.log(`\n[integration] project=${projectId}`);
}
