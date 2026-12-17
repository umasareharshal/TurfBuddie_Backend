import { ConflictError, ForbiddenError } from '#src/core/errors/index.js';
import { adminsRepository } from '#src/modules/admins/admins.repository.js';
import { coachesService } from '#src/modules/coaching/coaches.service.js';
import { ownersRepository } from '#src/modules/owners/owners.repository.js';
import { usersRepository } from '#src/modules/users/users.repository.js';

import { ownerClaimsService } from './owner-claims.service.js';
import { ensureUserProfile } from './profile.service.js';

/** Profile without device push tokens. */
function publicUserProfile(user) {
  if (!user) return null;
  const { fcmTokens: _tokens, ...profile } = user;
  return profile;
}

export const authService = {
  /**
   * Who is calling: role, profile and what the app should do next.
   *   needsProfile           true -> show "complete your profile", then POST /api/auth/profile
   *   claimsRefreshRequired  true -> the owner claim was just set; call getIdToken(true)
   * @param {import('#src/middlewares/auth.js').AuthIdentity} identity
   */
  async me(identity) {
    const base = {
      uid: identity.uid,
      email: identity.email,
      emailVerified: identity.emailVerified,
      phoneNumber: identity.phoneNumber,
    };

    if (identity.isAdmin) {
      const admin = await adminsRepository.findById(identity.uid);
      return {
        ...base,
        role: 'admin',
        isAdmin: true,
        profile: admin,
        needsProfile: false,
        claimsRefreshRequired: false,
      };
    }

    const owner = await ownersRepository.findById(identity.uid);
    if (owner) {
      const claimsRefreshRequired =
        identity.role !== 'owner' && (await ownerClaimsService.ensureOwnerClaim(identity.uid));
      return {
        ...base,
        role: 'owner',
        isAdmin: false,
        profile: owner,
        needsProfile: false,
        claimsRefreshRequired,
      };
    }

    if (identity.role === 'coach') {
      return {
        ...base,
        role: 'coach',
        isAdmin: false,
        profile: await coachesService.getOwn(identity.uid).catch(() => null),
        needsProfile: false,
        claimsRefreshRequired: false,
      };
    }

    const user = await usersRepository.findById(identity.uid);
    return {
      ...base,
      role: 'user',
      isAdmin: false,
      profile: publicUserProfile(user),
      needsProfile: user === null,
      claimsRefreshRequired: false,
    };
  },

  /**
   * Creates the player profile (+ 25 welcome points) after a first Firebase phone (SMS) or
   * email login. Safe to call again: an existing profile is returned unchanged.
   * @returns {Promise<{ created: boolean, profile: object }>}
   */
  async createProfile(identity, input) {
    if (identity.isAdmin) throw new ForbiddenError('Admin accounts do not use a player profile.');
    if (await ownersRepository.findById(identity.uid)) {
      throw new ForbiddenError('Owner accounts already have a profile.');
    }
    if (identity.role === 'coach') {
      throw new ForbiddenError('Coach accounts use their coach profile, not a player profile.');
    }

    const existing = await usersRepository.findById(identity.uid);
    if (existing) return { created: false, profile: publicUserProfile(existing) };

    const phone = identity.phoneNumber;
    if (phone) {
      const others = (await usersRepository.listByPhone(phone)).filter(
        (u) => u.id !== identity.uid,
      );
      if (others.length) {
        throw new ConflictError(
          'This number is already used by another account. Log in with WhatsApp or email instead.',
        );
      }
    }

    const { name, email, ...details } = input;
    const { created } = await ensureUserProfile(identity.uid, {
      name,
      email: identity.email ?? email ?? '',
      // Phone-only accounts count as verified (proved by the SMS code), like WhatsApp login.
      emailVerified: identity.email ? identity.emailVerified : Boolean(phone),
      phone,
      details,
    });
    const profile = publicUserProfile(await usersRepository.findById(identity.uid));
    return { created, profile };
  },
};
