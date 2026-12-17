/**
 * Sets the Firebase custom claim `role: "owner"` for every `owners/{uid}` that lacks it.
 * Reads Firestore, writes only Firebase Auth custom claims (other claims are kept).
 *
 *   npm run auth:backfill-owner-claims                 dry run (shows what would change)
 *   npm run auth:backfill-owner-claims -- --apply      set the claims
 *
 * Uses the project of the configured service account (.env.test -> DEV by default).
 * A protected (production) project is refused unless --allow-production is also passed,
 * with a service account that may write Firebase Auth. Only run that with explicit approval.
 */
/* eslint-disable no-console */
import { parseArgs } from 'node:util';

import { getFirebaseProjectId } from '#src/infrastructure/firebase.js';
import { authAccounts } from '#src/modules/auth/auth-accounts.js';
import { ownersRepository } from '#src/modules/owners/owners.repository.js';

import { PROTECTED_PROJECT_IDS } from '../tests/integration/support/safety.js';

async function main() {
  const { values } = parseArgs({
    options: {
      apply: { type: 'boolean', default: false },
      'allow-production': { type: 'boolean', default: false },
    },
  });

  const projectId = getFirebaseProjectId();
  if (PROTECTED_PROJECT_IDS.includes(projectId) && !values['allow-production']) {
    throw new Error(
      `Refusing to touch protected project "${projectId}" without --allow-production.`,
    );
  }

  const owners = await ownersRepository.list();
  console.log(
    `Project ${projectId}: ${owners.length} owner document(s). Mode: ${values.apply ? 'APPLY' : 'dry run'}\n`,
  );

  const counts = { set: 0, alreadySet: 0, noAccount: 0, admin: 0 };
  for (const owner of owners) {
    const account = await authAccounts.findByUid(owner.id);
    const claims = account?.customClaims ?? {};
    let action;
    if (!account) {
      action = 'skip: no Firebase account';
      counts.noAccount += 1;
    } else if (claims.admin === true) {
      action = 'skip: admin';
      counts.admin += 1;
    } else if (claims.role === 'owner') {
      action = 'ok: claim already set';
      counts.alreadySet += 1;
    } else {
      if (values.apply) await authAccounts.setCustomClaims(owner.id, { ...claims, role: 'owner' });
      action = values.apply ? 'claim set' : 'would set claim';
      counts.set += 1;
    }
    console.log(`  ${owner.id}  ${action}`);
  }

  console.log(
    `\n${values.apply ? 'Set' : 'Would set'}: ${counts.set}, already set: ${counts.alreadySet}, no account: ${counts.noAccount}, admins skipped: ${counts.admin}`,
  );
  if (!values.apply && counts.set) console.log('Run again with --apply to set the claims.');
  console.log('Owners see the claim after their next token refresh (or within 1 hour).');
  process.exit(0);
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
