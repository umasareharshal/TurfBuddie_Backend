/**
 * Authentication: every client (Android, web, Postman) sends a Firebase ID token in
 * `Authorization: Bearer <token>`, whatever the login method (Firebase phone auth,
 * WhatsApp OTP -> custom token, email/password). There are no session cookies.
 *
 * Roles come from Firebase custom claims: `{ admin: true }`, `{ role: 'owner' }` and
 * `{ role: 'coach' }`.
 *
 * Every guard checks revocation: a token of a disabled account (deactivated after a deletion
 * request) answers 401 ACCOUNT_DEACTIVATED, a token issued before revokeRefreshTokens() 401.
 * Token refresh itself happens at Firebase, which refuses disabled accounts and revoked
 * refresh tokens, so a deactivated user cannot get a new ID token either.
 * Owners created before the claim existed are recognised by their `owners/{uid}` document
 * until `npm run auth:backfill-owner-claims` (or GET /api/auth/me) has set their claim.
 */
import {
  AccountDeactivatedError,
  ForbiddenError,
  UnauthorizedError,
} from '#src/core/errors/index.js';
import { getAdminAuth } from '#src/infrastructure/firebase.js';
import { ownersRepository } from '#src/modules/owners/owners.repository.js';

/**
 * @typedef {object} AuthIdentity
 * @property {string} uid
 * @property {string | null} email
 * @property {boolean} emailVerified
 * @property {string | null} phoneNumber   E.164, e.g. +919876543210
 * @property {boolean} isAdmin
 * @property {'admin' | 'owner' | 'coach' | 'user'} role
 * @property {boolean} ownerClaimMissing   owner recognised by document, claim not set yet
 * @property {Record<string, unknown>} claims  decoded token
 */

/** @returns {AuthIdentity} */
function toIdentity(decoded) {
  const isAdmin = decoded.admin === true;
  const role = isAdmin
    ? 'admin'
    : ['owner', 'coach'].includes(decoded.role)
      ? decoded.role
      : 'user';
  return {
    uid: decoded.uid,
    email: decoded.email ?? null,
    emailVerified: decoded.email_verified === true,
    phoneNumber: decoded.phone_number ?? null,
    isAdmin,
    role,
    ownerClaimMissing: false,
    claims: decoded,
  };
}

function bearerToken(req) {
  const header = req.headers.authorization ?? '';
  if (!header.startsWith('Bearer ')) return null;
  return header.slice('Bearer '.length).trim() || null;
}

const authErrorCode = (err) => err?.code ?? err?.errorInfo?.code;

/**
 * Resolves the caller from the Bearer token. Returns null when no token was sent.
 * Throws UnauthorizedError when a token was sent but is invalid, expired or revoked, and
 * AccountDeactivatedError when its Firebase account is disabled (deactivated by an admin).
 * @param {{ checkRevoked?: boolean }} options checkRevoked (default true): also reject revoked
 *   sessions and disabled accounts (one extra call to Firebase). Without it an ID token of a
 *   deactivated account would keep working until it expires (up to 1 hour).
 * @returns {Promise<AuthIdentity | null>}
 */
export async function resolveIdentity(req, { checkRevoked = true } = {}) {
  const token = bearerToken(req);
  if (!token) return null;
  try {
    return toIdentity(await getAdminAuth().verifyIdToken(token, checkRevoked));
  } catch (err) {
    const code = authErrorCode(err);
    // Only Firebase token errors (auth/*) mean a bad token. Anything else (missing or invalid
    // credentials, SDK init failure) is a server fault: rethrow so it answers 500 and is logged,
    // instead of hiding behind "Invalid or expired token".
    if (typeof code !== 'string' || !code.startsWith('auth/')) throw err;
    req.log?.debug({ code }, 'Rejected Firebase ID token');
    if (code === 'auth/user-disabled') throw new AccountDeactivatedError();
    if (code === 'auth/id-token-revoked') {
      throw new UnauthorizedError('Your session has ended. Please log in again.');
    }
    throw new UnauthorizedError('Invalid or expired token');
  }
}

/** Upgrades a plain user to owner when an `owners/{uid}` document exists (claim not set yet). */
async function withLegacyOwnerRole(identity) {
  if (identity.role !== 'user') return identity;
  const owner = await ownersRepository.findById(identity.uid);
  return owner ? { ...identity, role: 'owner', ownerClaimMissing: true } : identity;
}

/**
 * Sets `req.auth` to the caller, or null for anonymous requests. Invalid tokens count as
 * anonymous; server faults (e.g. missing Firebase credentials) still fail the request.
 */
export function optionalAuth(options) {
  return async (req, _res, next) => {
    try {
      req.auth = await resolveIdentity(req, options);
    } catch (err) {
      if (!(err instanceof UnauthorizedError || err instanceof AccountDeactivatedError)) throw err;
      req.auth = null;
    }
    next();
  };
}

/** Requires a logged-in caller (any role). */
export function requireAuth(options) {
  return async (req, _res, next) => {
    const identity = await resolveIdentity(req, options);
    if (!identity) throw new UnauthorizedError();
    req.auth = identity;
    next();
  };
}

/**
 * Requires one of the given roles. Admins pass every role check.
 * @param {...('owner' | 'coach' | 'user')} roles
 */
export function requireRole(...roles) {
  return async (req, _res, next) => {
    let identity = await resolveIdentity(req, { checkRevoked: true });
    if (!identity) throw new UnauthorizedError();
    if (roles.includes('owner')) identity = await withLegacyOwnerRole(identity);
    if (!identity.isAdmin && !roles.includes(identity.role)) throw new ForbiddenError();
    req.auth = identity;
    next();
  };
}

/** Requires the `admin: true` custom claim. Revocation is always checked. */
export function requireAdmin() {
  return async (req, _res, next) => {
    const identity = await resolveIdentity(req, { checkRevoked: true });
    if (!identity) throw new UnauthorizedError();
    if (!identity.isAdmin) throw new ForbiddenError();
    req.auth = identity;
    next();
  };
}
