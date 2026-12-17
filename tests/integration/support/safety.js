/**
 * Safety rules for code that writes to a real Firebase project (integration tests, DEV seed).
 * Kept free of Firebase imports so it can be unit-tested offline.
 */

/** Projects that must never be written to, no matter what the env says. */
export const PROTECTED_PROJECT_IDS = Object.freeze(['turf-buddies']);

/**
 * Throws unless it is safe to write: the credentials belong to the explicitly configured
 * TEST_FIREBASE_PROJECT_ID, and that project is not a protected (production) project.
 */
export function assertSafeTestProject({ projectId, expectedProjectId }) {
  if (!expectedProjectId) {
    throw new Error(
      'TEST_FIREBASE_PROJECT_ID is not set. Add it to .env.test (the DEV Firebase project id).',
    );
  }
  if (!projectId) {
    throw new Error('Could not read project_id from the configured service account.');
  }
  for (const id of [projectId, expectedProjectId]) {
    if (PROTECTED_PROJECT_IDS.includes(id)) {
      throw new Error(`Refusing to write to protected project "${id}".`);
    }
  }
  if (projectId !== expectedProjectId) {
    throw new Error(
      `Service account project "${projectId}" does not match TEST_FIREBASE_PROJECT_ID "${expectedProjectId}".`,
    );
  }
}
