import { FieldValue } from 'firebase-admin/firestore';

import { fromQuery, fromSnapshot } from '#src/core/db/entity.js';
import { readDoc, readQuery, setDoc } from '#src/core/db/transaction.js';
import { validateWrite } from '#src/core/db/write-validation.js';
import { COLLECTIONS, collection } from '#src/infrastructure/collections.js';

import { bannerWriteSchema, normalizeBanner } from './banner.model.js';

const banners = () => collection(COLLECTIONS.BANNERS);

const newest = (a, b) => (b.createdAt?.getTime() ?? 0) - (a.createdAt?.getTime() ?? 0);

export const bannersRepository = {
  async findById(bannerId, { tx } = {}) {
    return fromSnapshot(await readDoc(banners().doc(bannerId), tx), normalizeBanner);
  },

  /** Active banners, newest first (sorted in memory: no composite index needed). */
  async listActive({ tx } = {}) {
    const snap = await readQuery(banners().where('active', '==', true), tx);
    return fromQuery(snap, normalizeBanner).sort(newest);
  },

  /** @returns {Promise<string>} the new banner id */
  async create(data, { tx } = {}) {
    const valid = validateWrite(bannerWriteSchema, data, 'banner');
    const ref = banners().doc();
    await setDoc(ref, { ...valid, createdAt: FieldValue.serverTimestamp() }, tx);
    return ref.id;
  },
};
