import { FieldValue } from 'firebase-admin/firestore';

import { fromQuery, fromSnapshot } from '#src/core/db/entity.js';
import { readDoc, readQuery, setDoc, updateDoc } from '#src/core/db/transaction.js';
import { validateWrite } from '#src/core/db/write-validation.js';
import { COLLECTIONS, collection } from '#src/infrastructure/collections.js';

import { normalizeTurf, turfUpdateSchema, turfWriteSchema } from './turf.model.js';

const turfs = () => collection(COLLECTIONS.TURFS);

export const turfsRepository = {
  async findById(turfId, { tx } = {}) {
    return fromSnapshot(await readDoc(turfs().doc(turfId), tx), normalizeTurf);
  },

  /** All turfs; `activeOnly` keeps turfs with `active: true` (old docs have no flag). */
  async list({ activeOnly = false, tx } = {}) {
    const query = activeOnly ? turfs().where('active', '==', true) : turfs();
    return fromQuery(await readQuery(query, tx), normalizeTurf);
  },

  async listByOwner(ownerId, { tx } = {}) {
    return fromQuery(await readQuery(turfs().where('ownerId', '==', ownerId), tx), normalizeTurf);
  },

  /** Active turf that owns a per-venue HelloTick API key (v1 partner API auth). */
  async findActiveByApiKey(apiKey, { tx } = {}) {
    const query = turfs()
      .where('hellotickApiKey', '==', apiKey)
      .where('active', '==', true)
      .limit(1);
    return fromQuery(await readQuery(query, tx), normalizeTurf)[0] ?? null;
  },

  /** Creates a turf with an empty booking list. @returns {Promise<string>} the new turf id */
  async create(data, { id, tx } = {}) {
    const valid = validateWrite(turfWriteSchema, data, 'turf');
    const ref = id ? turfs().doc(id) : turfs().doc();
    await setDoc(
      ref,
      {
        ...valid,
        timeSlots: [],
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
      },
      tx,
    );
    return ref.id;
  },

  async update(turfId, patch, { tx } = {}) {
    const valid = validateWrite(turfUpdateSchema, patch, 'turf update');
    await updateDoc(turfs().doc(turfId), { ...valid, updatedAt: FieldValue.serverTimestamp() }, tx);
  },
};
