/**
 * DEV only: credits loyalty points to users so redeeming can be tested.
 *
 *   npm run dev:grant-points                       500 points to every user in DEV
 *   npm run dev:grant-points -- --points 1000      another amount
 *   npm run dev:grant-points -- --uid <uid>        one user (repeat --uid for several)
 *
 * The fake test users (ids starting with "test") are skipped unless named with --uid: the
 * integration tests expect their seeded balances and history.
 *
 * Each credit updates `loyalty_points/{uid}` and adds a `loyalty_history` entry in one
 * transaction, like real credits. Refuses to run unless the service account belongs to
 * TEST_FIREBASE_PROJECT_ID and that project is not production.
 */
/* eslint-disable no-console */
import { config } from '#src/config/index.js';
import { runTransaction } from '#src/core/db/transaction.js';
import { getFirebaseProjectId } from '#src/infrastructure/firebase.js';
import { LOYALTY_TYPE } from '#src/modules/loyalty/loyalty.model.js';
import { loyaltyRepository } from '#src/modules/loyalty/loyalty.repository.js';
import { usersRepository } from '#src/modules/users/users.repository.js';

import { assertSafeTestProject } from '../tests/integration/support/safety.js';

function parseArgs(argv) {
  const uids = [];
  let points = 500;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--uid') uids.push(argv[(i += 1)]);
    else if (argv[i] === '--points') points = Number(argv[(i += 1)]);
  }
  if (!Number.isInteger(points) || points <= 0 || points > 100_000) {
    throw new Error('--points must be a whole number between 1 and 100000');
  }
  return { uids: uids.filter(Boolean), points };
}

async function main() {
  const { uids, points } = parseArgs(process.argv.slice(2));
  const projectId = getFirebaseProjectId();
  assertSafeTestProject({ projectId, expectedProjectId: config.test.firebaseProjectId });

  const targets = uids.length
    ? uids
    : (await usersRepository.list()).map((u) => u.id).filter((id) => !id.startsWith('test'));
  if (!targets.length) {
    console.log(`No users found in ${projectId}.`);
    process.exit(0);
  }

  console.log(`Crediting ${points} points to ${targets.length} user(s) in ${projectId}:`);
  for (const uid of targets) {
    const balance = await runTransaction(async (tx) => {
      const { balance: before } = await loyaltyRepository.getBalance(uid, { tx });
      await loyaltyRepository.setBalance(uid, before + points, { tx });
      await loyaltyRepository.addHistory(
        { userId: uid, amount: points, type: LOYALTY_TYPE.CREDIT, reason: 'Test credit (DEV)' },
        { tx },
      );
      return before + points;
    });
    console.log(`  ${uid}: balance ${balance}`);
  }
  process.exit(0);
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
