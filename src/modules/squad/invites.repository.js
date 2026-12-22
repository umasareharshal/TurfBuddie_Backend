import { FieldValue } from 'firebase-admin/firestore';

import { fromQuery, fromSnapshot } from '#src/core/db/entity.js';
import { readDoc, readQuery, setDoc, updateDoc } from '#src/core/db/transaction.js';
import { validateWrite } from '#src/core/db/write-validation.js';
import { COLLECTIONS, collection } from '#src/infrastructure/collections.js';

import { inviteUpdateSchema, inviteWriteSchema, normalizeInvite } from './invite.model.js';

const invites = () => collection(COLLECTIONS.SQUAD_INVITES);

const newestFirst = (a, b) => (b.createdAt?.getTime() ?? 0) - (a.createdAt?.getTime() ?? 0);

/**
 * squadInvites. Each query has one equality filter and is sorted in memory (newest first), so no
 * composite Firestore index is needed: a player or captain only ever has a handful of invites.
 */
export const invitesRepository = {
  async findById(inviteId, { tx } = {}) {
    return fromSnapshot(await readDoc(invites().doc(inviteId), tx), normalizeInvite);
  },

  /** Invites sent to this player (their incoming list). */
  async listByPlayer(playerUid, { tx } = {}) {
    const snap = await readQuery(invites().where('playerUid', '==', playerUid), tx);
    return fromQuery(snap, normalizeInvite).sort(newestFirst);
  },

  /** Invites this captain sent. */
  async listByCaptain(captainUid, { tx } = {}) {
    const snap = await readQuery(invites().where('captainUid', '==', captainUid), tx);
    return fromQuery(snap, normalizeInvite).sort(newestFirst);
  },

  /** Every invite for one listing (accept: the others are closed in the same transaction). */
  async listByListing(listingId, { tx } = {}) {
    const snap = await readQuery(invites().where('listingId', '==', listingId), tx);
    return fromQuery(snap, normalizeInvite).sort(newestFirst);
  },

  /** Writes the whole invite (new, or a cancelled / expired one sent again). */
  async put(inviteId, data, { tx } = {}) {
    const valid = validateWrite(inviteWriteSchema, data, 'squad invite');
    const now = FieldValue.serverTimestamp();
    await setDoc(invites().doc(inviteId), { ...valid, createdAt: now, updatedAt: now }, tx);
  },

  async update(inviteId, patch, { tx } = {}) {
    const valid = validateWrite(inviteUpdateSchema, patch, 'squad invite update');
    await updateDoc(
      invites().doc(inviteId),
      { ...valid, updatedAt: FieldValue.serverTimestamp() },
      tx,
    );
  },
};
