/**
 * Firebase Authentication accounts (not Firestore). Thin wrapper so services stay testable
 * and Firebase error codes are handled in one place.
 */
import { getAdminAuth } from '#src/infrastructure/firebase.js';

export const isFirebaseAuthError = (err, code) =>
  err?.code === code || err?.errorInfo?.code === code;

async function orNull(promise) {
  try {
    return await promise;
  } catch (err) {
    if (isFirebaseAuthError(err, 'auth/user-not-found')) return null;
    throw err;
  }
}

export const authAccounts = {
  /** @returns {Promise<import('firebase-admin/auth').UserRecord | null>} */
  findByUid: (uid) => orNull(getAdminAuth().getUser(uid)),

  /** @returns {Promise<import('firebase-admin/auth').UserRecord | null>} */
  findByPhone: (phoneE164) => orNull(getAdminAuth().getUserByPhoneNumber(phoneE164)),

  /** @returns {Promise<import('firebase-admin/auth').UserRecord | null>} */
  findByEmail: (email) => orNull(getAdminAuth().getUserByEmail(email)),

  /**
   * Firebase "reset password" link. Used as the "set your password" link for accounts that
   * were created without a password (coaches), so no password is ever sent by email.
   */
  passwordResetLink: (email) => getAdminAuth().generatePasswordResetLink(email),

  /**
   * @param {{ uid?: string, phoneNumber?: string, email?: string, password?: string,
   *           displayName?: string, emailVerified?: boolean }} data
   */
  create: (data) => getAdminAuth().createUser(data),

  /**
   * @param {{ phoneNumber?: string, emailVerified?: boolean, displayName?: string,
   *           password?: string }} updates
   */
  update: (uid, updates) => getAdminAuth().updateUser(uid, updates),

  delete: (uid) => getAdminAuth().deleteUser(uid),

  /** Signs the user out on every device (their refresh tokens stop working). */
  revokeSessions: (uid) => getAdminAuth().revokeRefreshTokens(uid),

  /**
   * Disables (or enables again) the account: Firebase then refuses every login and token
   * refresh, and verifyIdToken(token, true) rejects its ID tokens (auth/user-disabled).
   * @returns {Promise<boolean>} false when there is no such account
   */
  async setDisabled(uid, disabled) {
    try {
      await getAdminAuth().updateUser(uid, { disabled });
      return true;
    } catch (err) {
      if (isFirebaseAuthError(err, 'auth/user-not-found')) return false;
      throw err;
    }
  },

  /** Custom token for `signInWithCustomToken` in the apps (valid for 1 hour). */
  createCustomToken: (uid, claims) => getAdminAuth().createCustomToken(uid, claims),

  /** Replaces the custom claims. Clients see them after their next token refresh. */
  setCustomClaims: (uid, claims) => getAdminAuth().setCustomUserClaims(uid, claims),
};
