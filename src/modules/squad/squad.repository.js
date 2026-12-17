import { FieldValue } from 'firebase-admin/firestore';

import { fromQuery, fromSnapshot } from '#src/core/db/entity.js';
import { readDoc, readQuery, setDoc, updateDoc } from '#src/core/db/transaction.js';
import { validateWrite } from '#src/core/db/write-validation.js';
import { COLLECTIONS, collection } from '#src/infrastructure/collections.js';

import {
  LISTING_STATUS,
  listingUpdateSchema,
  listingWriteSchema,
  normalizeListing,
} from './listing.model.js';

const listings = () => collection(COLLECTIONS.SQUAD_LISTINGS);

const byStart = (a, b) => (a.availableFrom?.getTime() ?? 0) - (b.availableFrom?.getTime() ?? 0);

/**
 * Queries use one equality filter each and are filtered / sorted in memory, so no composite
 * Firestore index is needed (listings are short-lived and few).
 */
export const squadRepository = {
  async findById(listingId, { tx } = {}) {
    return fromSnapshot(await readDoc(listings().doc(listingId), tx), normalizeListing);
  },

  /** Every active listing (expired ones included: the service filters them). */
  async listActive({ tx } = {}) {
    const snap = await readQuery(listings().where('status', '==', LISTING_STATUS.ACTIVE), tx);
    return fromQuery(snap, normalizeListing).sort(byStart);
  },

  /** Listings in one status (picked: outcome reminders). */
  async listByStatus(status, { tx } = {}) {
    const snap = await readQuery(listings().where('status', '==', status), tx);
    return fromQuery(snap, normalizeListing).sort(byStart);
  },

  async listByUser(userId, { tx } = {}) {
    const snap = await readQuery(listings().where('userId', '==', userId), tx);
    return fromQuery(snap, normalizeListing).sort(byStart);
  },

  async listPickedBy(captainId, { tx } = {}) {
    const snap = await readQuery(listings().where('pickedBy', '==', captainId), tx);
    return fromQuery(snap, normalizeListing).sort(byStart);
  },

  newId() {
    return listings().doc().id;
  },

  async create(listingId, data, { tx } = {}) {
    const valid = validateWrite(listingWriteSchema, data, 'squad listing');
    const now = FieldValue.serverTimestamp();
    await setDoc(listings().doc(listingId), { ...valid, createdAt: now, updatedAt: now }, tx);
  },

  async update(listingId, data, { tx } = {}) {
    const valid = validateWrite(listingUpdateSchema, data, 'squad listing update');
    await updateDoc(
      listings().doc(listingId),
      { ...valid, updatedAt: FieldValue.serverTimestamp() },
      tx,
    );
  },
};
