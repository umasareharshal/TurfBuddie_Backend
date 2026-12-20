/**
 * Account deletion requests (Play Store / App Store "delete my account"), for players, turf
 * owners and coaches: `accountDeletionRequests/{uid}`, one per account (a new request after a
 * rejected / cancelled / completed one starts over; `history` keeps every status change).
 *
 *   pending --admin--> approved --admin--> completed
 *      |                  \--admin--> rejected
 *      |--admin--> rejected
 *      \--account holder--> cancelled
 *
 * This records the request and its status and notifies both sides (push + in-app list). The
 * data itself is deleted by an admin following the data-retention policy (bookings and
 * payments must be kept for accounting), who then marks the request completed.
 * Each change runs in a transaction on the request document.
 */
import { FieldValue, Timestamp } from 'firebase-admin/firestore';

import { toIsoString } from '#src/core/db/dates.js';
import { readDoc, readQuery, runTransaction, setDoc } from '#src/core/db/transaction.js';
import { BadRequestError, ConflictError, NotFoundError } from '#src/core/errors/index.js';
import { logger } from '#src/core/logger.js';
import { COLLECTIONS, collection } from '#src/infrastructure/collections.js';
import { roleNotifications } from '#src/modules/notifications/role-notifications.js';
import { ownersRepository } from '#src/modules/owners/owners.repository.js';
import { usersRepository } from '#src/modules/users/users.repository.js';

export const DELETION_STATUS = Object.freeze({
  PENDING: 'pending',
  APPROVED: 'approved',
  REJECTED: 'rejected',
  COMPLETED: 'completed',
  CANCELLED: 'cancelled',
});

const OPEN = [DELETION_STATUS.PENDING, DELETION_STATUS.APPROVED];

/** Status changes an admin may make. */
const ADMIN_MOVES = {
  [DELETION_STATUS.PENDING]: [DELETION_STATUS.APPROVED, DELETION_STATUS.REJECTED],
  [DELETION_STATUS.APPROVED]: [DELETION_STATUS.COMPLETED, DELETION_STATUS.REJECTED],
};

const requests = () => collection(COLLECTIONS.ACCOUNT_DELETION_REQUESTS);
const MAX_HISTORY = 20;

export function deletionView(id, data) {
  if (!data) return null;
  return {
    id,
    uid: data.uid ?? id,
    role: data.role ?? 'user',
    name: data.name ?? null,
    email: data.email ?? null,
    phone: data.phone ?? null,
    reason: data.reason ?? null,
    status: data.status,
    adminNote: data.adminNote ?? null,
    requestedAt: toIsoString(data.requestedAt),
    updatedAt: toIsoString(data.updatedAt),
    decidedBy: data.decidedBy ?? null,
    history: (data.history ?? []).map((h) => ({ ...h, at: toIsoString(h.at) })),
  };
}

async function nameOf(identity) {
  const profile =
    identity.role === 'owner'
      ? await ownersRepository.findById(identity.uid).catch(() => null)
      : await usersRepository.findById(identity.uid).catch(() => null);
  return profile?.name ?? null;
}

const entry = (status, by, note = null) => ({ status, by, note, at: Timestamp.now() });

export const accountDeletionService = {
  /** The caller's request, or null. */
  async mine(identity) {
    const snap = await readDoc(requests().doc(identity.uid));
    return { request: snap.exists ? deletionView(snap.id, snap.data()) : null };
  },

  /** POST /api/account/deletion-request { reason? }. 409 while one is pending / approved. */
  async request(identity, { reason = null }, log = logger) {
    const name = await nameOf(identity);
    const saved = await runTransaction(async (tx) => {
      const ref = requests().doc(identity.uid);
      const snap = await readDoc(ref, tx);
      const prev = snap.exists ? snap.data() : null;
      if (prev && OPEN.includes(prev.status)) {
        throw new ConflictError(`You already have a deletion request (${prev.status}).`);
      }
      const data = {
        uid: identity.uid,
        role: identity.role === 'admin' ? 'user' : identity.role,
        name,
        email: identity.email,
        phone: identity.phoneNumber,
        reason,
        status: DELETION_STATUS.PENDING,
        adminNote: null,
        decidedBy: null,
        requestedAt: Timestamp.now(),
        updatedAt: FieldValue.serverTimestamp(),
        history: [...(prev?.history ?? []), entry(DELETION_STATUS.PENDING, 'self')].slice(
          -MAX_HISTORY,
        ),
      };
      await setDoc(ref, data, tx);
      return deletionView(ref.id, { ...data, updatedAt: new Date() });
    });
    log.info({ role: saved.role }, 'Account deletion requested');
    void roleNotifications.accountDeletionRequested(saved, log);
    void roleNotifications.accountDeletionStatus(saved, log);
    return { request: saved };
  },

  /** DELETE /api/account/deletion-request: the account holder withdraws a pending request. */
  async cancel(identity, log = logger) {
    const saved = await runTransaction(async (tx) => {
      const ref = requests().doc(identity.uid);
      const snap = await readDoc(ref, tx);
      if (!snap.exists) throw new NotFoundError('No deletion request');
      const prev = snap.data();
      if (prev.status !== DELETION_STATUS.PENDING) {
        throw new ConflictError(`A ${prev.status} request cannot be cancelled.`);
      }
      const patch = {
        status: DELETION_STATUS.CANCELLED,
        updatedAt: FieldValue.serverTimestamp(),
        history: [...(prev.history ?? []), entry(DELETION_STATUS.CANCELLED, 'self')].slice(
          -MAX_HISTORY,
        ),
      };
      await setDoc(ref, patch, tx, { merge: true });
      return deletionView(ref.id, { ...prev, ...patch, updatedAt: new Date() });
    });
    void roleNotifications.accountDeletionStatus(saved, log);
    return { request: saved };
  },

  /** Admin: requests, newest first, optionally of one status (offset pagination). */
  async list({ status, limit, cursor }) {
    const query = status ? requests().where('status', '==', status) : requests();
    const all = (await readQuery(query)).docs
      .map((d) => deletionView(d.id, d.data()))
      .sort((a, b) => (b.requestedAt ?? '').localeCompare(a.requestedAt ?? ''));
    const next = cursor + limit;
    return {
      requests: all.slice(cursor, next),
      meta: { total: all.length, nextCursor: next < all.length ? next : null },
    };
  },

  /** Admin: approve, reject or complete a request (with an optional note for the user). */
  async decide(adminUid, uid, { status, note = null }, log = logger) {
    const saved = await runTransaction(async (tx) => {
      const ref = requests().doc(uid);
      const snap = await readDoc(ref, tx);
      if (!snap.exists) throw new NotFoundError('Deletion request not found');
      const prev = snap.data();
      if (!(ADMIN_MOVES[prev.status] ?? []).includes(status)) {
        throw new BadRequestError(`A ${prev.status} request cannot be ${status}.`);
      }
      const patch = {
        status,
        adminNote: note,
        decidedBy: adminUid,
        updatedAt: FieldValue.serverTimestamp(),
        history: [...(prev.history ?? []), entry(status, adminUid, note)].slice(-MAX_HISTORY),
      };
      await setDoc(ref, patch, tx, { merge: true });
      return deletionView(ref.id, { ...prev, ...patch, updatedAt: new Date() });
    });
    log.info({ uid, status }, 'Account deletion request updated');
    void roleNotifications.accountDeletionStatus(saved, log);
    return { request: saved };
  },
};
