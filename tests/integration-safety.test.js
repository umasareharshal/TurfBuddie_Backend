import { describe, expect, it } from 'vitest';

import { PROTECTED_PROJECT_IDS, assertSafeTestProject } from './integration/support/safety.js';

// Offline unit tests for the guard that keeps test writes away from production.
describe('integration test safety guard', () => {
  const safe = { projectId: 'turfbuddie-dev', expectedProjectId: 'turfbuddie-dev' };

  it('accepts the configured DEV project', () => {
    expect(() => assertSafeTestProject(safe)).not.toThrow();
  });

  it.each(PROTECTED_PROJECT_IDS)('refuses protected project %s', (id) => {
    expect(() => assertSafeTestProject({ projectId: id, expectedProjectId: id })).toThrow(
      /protected project/,
    );
  });

  it('refuses when the key does not belong to TEST_FIREBASE_PROJECT_ID', () => {
    expect(() => assertSafeTestProject({ ...safe, projectId: 'some-other-project' })).toThrow(
      /does not match/,
    );
  });

  it('refuses when TEST_FIREBASE_PROJECT_ID is missing', () => {
    expect(() => assertSafeTestProject({ ...safe, expectedProjectId: undefined })).toThrow(
      /TEST_FIREBASE_PROJECT_ID/,
    );
  });
});
