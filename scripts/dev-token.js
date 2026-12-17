/**
 * Prints a real Firebase ID token for a DEV user, for testing the API in Postman.
 *
 *   npm run dev:token                    seeded fake user
 *   npm run dev:token -- --as owner      seeded fake owner  (claim role: "owner")
 *   npm run dev:token -- --as admin      seeded fake admin  (claim admin: true)
 *   npm run dev:token -- --as coach      demo coach from `npm run dev:seed-coaching` (claim role: "coach")
 *   npm run dev:token -- --uid <uid>     any DEV user id (add --as owner/admin/coach for claims)
 *
 * How: creates a custom token with the Admin SDK (claims included), then exchanges it for an
 * ID token through the Firebase Auth REST API, exactly like signInWithCustomToken in the apps.
 * The token is valid for 1 hour.
 *
 * DEV only: refuses to run unless the service account belongs to TEST_FIREBASE_PROJECT_ID.
 * Needs FIREBASE_WEB_API_KEY (the DEV project's public Web API key) in .env.test.
 */
/* eslint-disable no-console */
import { parseArgs } from 'node:util';

import { config } from '#src/config/index.js';
import { getAdminAuth, getFirebaseProjectId } from '#src/infrastructure/firebase.js';

import { FAKE } from '../tests/fixtures/firestore-fixtures.js';
import { assertSafeTestProject } from '../tests/integration/support/safety.js';

const PRESETS = {
  user: { uid: FAKE.USER_UID, claims: {} },
  owner: { uid: FAKE.OWNER_UID, claims: { role: 'owner' } },
  admin: { uid: FAKE.ADMIN_UID, claims: { admin: true } },
  // Demo coach from `npm run dev:seed-coaching` (run that first).
  coach: { uid: FAKE.COACH_UID, claims: { role: 'coach' } },
};

async function main() {
  const { values } = parseArgs({
    options: {
      as: { type: 'string', default: 'user' },
      uid: { type: 'string' },
      raw: { type: 'boolean', default: false },
    },
  });

  const preset = PRESETS[values.as];
  if (!preset) throw new Error(`--as must be one of: ${Object.keys(PRESETS).join(', ')}`);

  assertSafeTestProject({
    projectId: getFirebaseProjectId(),
    expectedProjectId: config.test.firebaseProjectId,
  });
  const apiKey = config.firebase.webApiKey;
  if (!apiKey) {
    throw new Error(
      'FIREBASE_WEB_API_KEY is not set in .env.test (Firebase Console > Project settings > General > Web API Key).',
    );
  }

  const uid = values.uid ?? preset.uid;
  const customToken = await getAdminAuth().createCustomToken(uid, preset.claims);

  const response = await fetch(
    `https://identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=${apiKey}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: customToken, returnSecureToken: true }),
    },
  );
  const body = await response.json();
  if (!response.ok) throw new Error(`Firebase rejected the token exchange: ${body.error?.message}`);

  if (values.raw) {
    console.log(body.idToken);
  } else {
    const expires = new Date(Date.now() + Number(body.expiresIn) * 1000);
    console.log(
      `\nFirebase ID token for ${uid} (${values.as}), valid until ${expires.toLocaleTimeString()}:\n`,
    );
    console.log(body.idToken);
    console.log(
      '\nPostman: paste it into the environment variable for this role (idToken / ownerToken / adminToken / coachToken).\n',
    );
  }
  process.exit(0);
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
