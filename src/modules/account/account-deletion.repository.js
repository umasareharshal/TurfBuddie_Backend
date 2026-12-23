import { FieldValue } from 'firebase-admin/firestore';

import { fromQuery, fromSnapshot } from '#src/core/db/entity.js';
import { readDoc, readQuery, setDoc, updateDoc } from '#src/core/db/transaction.js';
import { validateWrite } from '#src/core/db/write-validation.js';
import { COLLECTIONS, collection } from '#src/infrastructure/collections.js';

import {
  deletionRequestUpdateSchema,
  deletionRequestWriteSchema,
  normalizeDeletionRequest,
} from './account-deletion.model.js';

const requests = () => collection(COLLECTIONS.ACCOUNT_DELETION_REQUESTS);

/** Newest request first. */
const newestFirst = (a, b) => (b.requestedAt?.getTime() ?? 0) - (a.requestedAt?.getTime() ?? 0);

export const accountDeletionRepository = {
  newId() {
    return requests().doc().id;
  },

  async findById(requestId, { tx } = {}) {
    return fromSnapshot(await readDoc(requests().doc(requestId), tx), normalizeDeletionRequest);
  },

  /** Every request of one account, newest first. */
  async listByUid(uid, { tx } = {}) {
    const snap = await readQuery(requests().where('uid', '==', uid), tx);
    return fromQuery(snap, normalizeDeletionRequest).sort(newestFirst);
  },

  /** @param {string} [status] one status, or every request */
  async list(status) {
    const query = status ? requests().where('status', '==', status) : requests();
    return fromQuery(await query.get(), normalizeDeletionRequest).sort(newestFirst);
  },

  async create(requestId, data, { tx } = {}) {
    const valid = validateWrite(deletionRequestWriteSchema, data, 'account deletion request');
    const now = FieldValue.serverTimestamp();
    await setDoc(requests().doc(requestId), { ...valid, createdAt: now, updatedAt: now }, tx);
  },

  async update(requestId, patch, { tx } = {}) {
    const valid = validateWrite(deletionRequestUpdateSchema, patch, 'account deletion update');
    await updateDoc(
      requests().doc(requestId),
      { ...valid, updatedAt: FieldValue.serverTimestamp() },
      tx,
    );
  },
};
