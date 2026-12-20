/**
 * Account deletion: the user asks (in the app), an admin processes the request, the account is
 * deactivated. See account-deletion.model.js for the lifecycle.
 *
 * Deactivating locks the account without deleting anything:
 *   1. the Firebase account is disabled and its refresh tokens revoked: no login (email, SMS,
 *      WhatsApp OTP), no token refresh, and every API guard rejects its ID tokens at once
 *      (401 ACCOUNT_DEACTIVATED, middlewares/auth.js);
 *   2. users/{uid} is marked `accountStatus: deactivated` (WhatsApp OTP login refuses the
 *      number, admin views show it);
 *   3. its push devices are removed, and a coach profile is suspended (hidden from customers).
 * Bookings, trials, payments, refunds and ledger entries are kept for the records.
 *
 * The Firebase account is locked first: if a later step fails, the account is already safe and
 * processing again repeats only what is left (every step is idempotent).
 */
import { runTransaction } from '#src/core/db/transaction.js';
import { ConflictError, ForbiddenError, NotFoundError } from '#src/core/errors/index.js';
import { logger } from '#src/core/logger.js';
import { authAccounts } from '#src/modules/auth/auth-accounts.js';
import { coachesRepository } from '#src/modules/coaching/coaches.repository.js';
import { COACH_STATUS } from '#src/modules/coaching/coaching.model.js';
import { pushTokensRepository } from '#src/modules/notifications/push-tokens.repository.js';
import { ownersRepository } from '#src/modules/owners/owners.repository.js';
import { ACCOUNT_STATUS } from '#src/modules/users/user.model.js';
import { usersRepository } from '#src/modules/users/users.repository.js';

import {
  DELETABLE_ROLES,
  DELETION_REQUEST_STATUS as STATUS,
  adminRequestView,
  ownRequestView,
} from './account-deletion.model.js';
import { accountDeletionRepository as requests } from './account-deletion.repository.js';

const DEACTIVATED_COACH_REASON = 'Account deactivated at the account holder’s request';

const changedMeanwhile = () =>
  new ConflictError('This request was just changed. Please refresh and try again.');

async function findRequest(requestId, { tx } = {}) {
  const request = await requests.findById(requestId, { tx });
  if (!request) throw new NotFoundError('Account deletion request not found');
  return request;
}

/** Who is asking: refuses accounts that are closed by the team, not in the app. */
async function assertCanRequest(identity) {
  if (identity.isAdmin) {
    throw new ForbiddenError('Admin accounts cannot be deleted from the app.');
  }
  if (identity.role === 'owner' || (await ownersRepository.findById(identity.uid))) {
    throw new ForbiddenError(
      'Turf owner accounts are closed by the TurfBuddie team. Please contact support.',
    );
  }
  if (!DELETABLE_ROLES.includes(identity.role)) {
    throw new ForbiddenError('This account cannot be deleted from the app.');
  }
}

/** Name and contact details copied onto the request, so admins see who it was. */
async function contactOf(identity) {
  if (identity.role === 'coach') {
    const coach = await coachesRepository.findByUid(identity.uid);
    return {
      name: coach?.name ?? null,
      email: coach?.email ?? identity.email ?? null,
      phone: coach?.phone ?? identity.phoneNumber ?? null,
    };
  }
  const user = await usersRepository.findById(identity.uid);
  return {
    name: user?.name ?? null,
    email: user?.email || identity.email || null,
    phone: user?.phone ?? identity.phoneNumber ?? null,
  };
}

/** Best-effort clean-up after the account is locked: never fails the request. */
async function afterDeactivation(request, log) {
  const outcome = { devicesRemoved: 0, coachSuspended: false };
  try {
    const devices = await pushTokensRepository.listByUser(request.uid);
    if (devices.length) await pushTokensRepository.removeTokens(devices.map((d) => d.token));
    outcome.devicesRemoved = devices.length;
  } catch (err) {
    log.error({ err, uid: request.uid }, 'Could not remove push devices of a deactivated account');
  }
  try {
    const coach = await coachesRepository.findByUid(request.uid);
    if (coach && [COACH_STATUS.APPROVED, COACH_STATUS.PENDING].includes(coach.status)) {
      await coachesRepository.update(coach.id, {
        status: COACH_STATUS.SUSPENDED,
        suspendedReason: DEACTIVATED_COACH_REASON,
      });
      outcome.coachSuspended = true;
    }
  } catch (err) {
    log.error({ err, uid: request.uid }, 'Could not suspend the coach of a deactivated account');
  }
  return outcome;
}

export const accountDeletionService = {
  // ---------------------------------------------------------------- the account holder

  /**
   * Asks for the account to be deleted. Asking again while a request is pending returns it.
   * @param {import('#src/middlewares/auth.js').AuthIdentity} identity
   * @returns {Promise<{ created: boolean, request: object }>}
   */
  async request(identity, { reason } = {}, log = logger, now = new Date()) {
    await assertCanRequest(identity);
    const contact = await contactOf(identity);
    const result = await runTransaction(async (tx) => {
      const pending = (await requests.listByUid(identity.uid, { tx })).find(
        (r) => r.status === STATUS.PENDING,
      );
      if (pending) return { created: false, request: pending };
      const id = requests.newId();
      const data = {
        uid: identity.uid,
        role: identity.role,
        ...contact,
        reason: reason ?? null,
        status: STATUS.PENDING,
        requestedAt: now,
        processedAt: null,
        processedBy: null,
        adminNote: null,
        authDisabled: null,
        sessionsRevokedAt: null,
        cancelledAt: null,
        reactivatedAt: null,
        reactivatedBy: null,
      };
      await requests.create(id, data, { tx });
      return { created: true, request: { id, ...data } };
    });
    if (result.created) {
      log.info({ uid: identity.uid, requestId: result.request.id }, 'Account deletion requested');
    }
    return { created: result.created, request: ownRequestView(result.request) };
  },

  /** The caller's latest request (any status), or null. */
  async getOwn(uid) {
    const [latest] = await requests.listByUid(uid);
    return ownRequestView(latest ?? null);
  },

  /** Withdraws the caller's pending request. */
  async cancelOwn(uid, log = logger, now = new Date()) {
    const cancelled = await runTransaction(async (tx) => {
      const pending = (await requests.listByUid(uid, { tx })).find(
        (r) => r.status === STATUS.PENDING,
      );
      if (!pending) return null;
      const patch = { status: STATUS.CANCELLED, cancelledAt: now };
      await requests.update(pending.id, patch, { tx });
      return { ...pending, ...patch };
    });
    if (!cancelled) throw new ConflictError('You have no pending account deletion request.');
    log.info({ uid, requestId: cancelled.id }, 'Account deletion request withdrawn');
    return ownRequestView(cancelled);
  },

  // ---------------------------------------------------------------- admin

  /** @param {string} [status] */
  async adminList(status) {
    return (await requests.list(status)).map(adminRequestView);
  },

  async adminGet(requestId) {
    const request = await findRequest(requestId);
    const user = await usersRepository.findById(request.uid);
    return {
      ...adminRequestView(request),
      accountStatus: user?.accountStatus ?? null,
    };
  },

  /**
   * Processes a pending request: the account is deactivated (see the top of this file).
   * Processing a request that is already processed changes nothing and returns it.
   * @returns {Promise<{ request: object, alreadyProcessed: boolean, cleanup?: object }>}
   */
  async process(requestId, adminUid, { note } = {}, log = logger, now = new Date()) {
    const request = await findRequest(requestId);
    if (request.status === STATUS.PROCESSED) {
      return { request: adminRequestView(request), alreadyProcessed: true };
    }
    if (request.status !== STATUS.PENDING) {
      throw new ConflictError(`This request is ${request.status} and cannot be processed.`);
    }
    if (request.uid === adminUid) {
      throw new ForbiddenError('You cannot process a request for your own account.');
    }

    // 1. Lock the Firebase account (no login, no token refresh, tokens rejected by the API).
    const authDisabled = await authAccounts.setDisabled(request.uid, true);
    if (authDisabled) await authAccounts.revokeSessions(request.uid);

    // 2. Record it, together with the profile, in one transaction.
    const patch = {
      status: STATUS.PROCESSED,
      processedAt: now,
      processedBy: adminUid,
      adminNote: note ?? null,
      authDisabled,
      sessionsRevokedAt: authDisabled ? now : null,
    };
    const done = await runTransaction(async (tx) => {
      const fresh = await findRequest(requestId, { tx });
      const user = await usersRepository.findById(request.uid, { tx });
      if (fresh.status !== STATUS.PENDING) return null;
      await requests.update(requestId, patch, { tx });
      if (user) {
        await usersRepository.update(
          request.uid,
          {
            accountStatus: ACCOUNT_STATUS.DEACTIVATED,
            deactivatedAt: now,
            deactivatedBy: adminUid,
            deletionRequestId: requestId,
          },
          { tx },
        );
      }
      return { ...fresh, ...patch };
    });

    if (!done) {
      // Withdrawn by the user meanwhile: unlock again (another admin finishing it is fine).
      const fresh = await findRequest(requestId);
      if (fresh.status === STATUS.PROCESSED) {
        return { request: adminRequestView(fresh), alreadyProcessed: true };
      }
      if (authDisabled) await authAccounts.setDisabled(request.uid, false);
      throw changedMeanwhile();
    }

    // 3. Clean-up (push devices, coach profile).
    const cleanup = await afterDeactivation(done, log);
    log.info(
      { requestId, uid: request.uid, adminUid, authDisabled, ...cleanup },
      'Account deactivated (deletion request processed)',
    );
    return { request: adminRequestView(done), alreadyProcessed: false, cleanup };
  },

  /** Keeps the account: the request is rejected with a note the user sees. */
  async reject(requestId, adminUid, { note }, log = logger, now = new Date()) {
    const rejected = await runTransaction(async (tx) => {
      const request = await findRequest(requestId, { tx });
      if (request.status !== STATUS.PENDING) {
        throw new ConflictError(`This request is ${request.status} and cannot be rejected.`);
      }
      const patch = {
        status: STATUS.REJECTED,
        processedAt: now,
        processedBy: adminUid,
        adminNote: note,
      };
      await requests.update(requestId, patch, { tx });
      return { ...request, ...patch };
    });
    log.info({ requestId, uid: rejected.uid, adminUid }, 'Account deletion request rejected');
    return adminRequestView(rejected);
  },

  /**
   * Undoes a deactivation (e.g. processed by mistake): the Firebase account is enabled again
   * and the profile marked active. A suspended coach profile stays suspended until an admin
   * reinstates it (POST /api/admin/coaches/:coachId/reinstate). The user logs in again.
   */
  async reactivate(uid, adminUid, { note } = {}, log = logger, now = new Date()) {
    const enabled = await authAccounts.setDisabled(uid, false);
    if (!enabled) throw new NotFoundError('No Firebase account with this uid');

    const processed = await runTransaction(async (tx) => {
      const user = await usersRepository.findById(uid, { tx });
      const latest = (await requests.listByUid(uid, { tx })).find(
        (r) => r.status === STATUS.PROCESSED && !r.reactivatedAt,
      );
      if (user) {
        await usersRepository.update(
          uid,
          {
            accountStatus: ACCOUNT_STATUS.ACTIVE,
            deactivatedAt: null,
            deactivatedBy: null,
            deletionRequestId: null,
          },
          { tx },
        );
      }
      if (!latest) return null;
      const patch = {
        reactivatedAt: now,
        reactivatedBy: adminUid,
        ...(note && {
          adminNote: `${latest.adminNote ? `${latest.adminNote}\n` : ''}Reactivated: ${note}`.slice(
            -500,
          ),
        }),
      };
      await requests.update(latest.id, patch, { tx });
      return { ...latest, ...patch };
    });
    log.info({ uid, adminUid, requestId: processed?.id ?? null }, 'Account reactivated');
    return {
      uid,
      accountStatus: ACCOUNT_STATUS.ACTIVE,
      request: processed ? adminRequestView(processed) : null,
    };
  },
};
