/**
 * Owner role as a Firebase custom claim (`role: "owner"`), so owner checks need no database
 * read. Owners created before the claim existed get it here (on GET /api/auth/me, or in bulk
 * with `npm run auth:backfill-owner-claims`).
 */
import { ownersRepository } from '#src/modules/owners/owners.repository.js';

import { authAccounts } from './auth-accounts.js';

export const ownerClaimsService = {
  /**
   * Sets `role: "owner"` (keeping other claims) when `owners/{uid}` exists and the claim is
   * missing. @returns {Promise<boolean>} true when the claim was just set
   */
  async ensureOwnerClaim(uid) {
    const owner = await ownersRepository.findById(uid);
    if (!owner) return false;

    const account = await authAccounts.findByUid(uid);
    if (!account) return false;

    const claims = account.customClaims ?? {};
    if (claims.role === 'owner' || claims.admin === true) return false;

    await authAccounts.setCustomClaims(uid, { ...claims, role: 'owner' });
    return true;
  },
};
