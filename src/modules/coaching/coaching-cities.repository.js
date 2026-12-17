import { FieldValue } from 'firebase-admin/firestore';

import { fromQuery, fromSnapshot } from '#src/core/db/entity.js';
import { readDoc, readQuery, setDoc, updateDoc } from '#src/core/db/transaction.js';
import { validateWrite } from '#src/core/db/write-validation.js';
import { COLLECTIONS, collection } from '#src/infrastructure/collections.js';

import { cityWriteSchema, normalizeCity } from './coaching.model.js';

const cities = () => collection(COLLECTIONS.COACHING_CITIES);

export const coachingCitiesRepository = {
  async findById(cityId, { tx } = {}) {
    return fromSnapshot(await readDoc(cities().doc(cityId), tx), normalizeCity);
  },

  /** City that an older (merged) city slug now points to. */
  async findByAlias(slug, { tx } = {}) {
    const snap = await readQuery(cities().where('aliases', 'array-contains', slug).limit(1), tx);
    return fromQuery(snap, normalizeCity)[0] ?? null;
  },

  async list() {
    return fromQuery(await cities().get(), normalizeCity).sort((a, b) =>
      (a.name ?? '').localeCompare(b.name ?? ''),
    );
  },

  async create(cityId, data, { tx } = {}) {
    const valid = validateWrite(cityWriteSchema, data, 'coaching city');
    await setDoc(cities().doc(cityId), { ...valid, createdAt: FieldValue.serverTimestamp() }, tx);
  },

  /** Adds areas (already cleaned names) without duplicating existing ones. */
  async addAreas(cityId, areas, { tx } = {}) {
    if (!areas.length) return;
    await updateDoc(cities().doc(cityId), { areas: FieldValue.arrayUnion(...areas) }, tx);
  },

  async update(cityId, data, { tx } = {}) {
    const valid = validateWrite(cityWriteSchema.partial().strict(), data, 'coaching city update');
    await updateDoc(cities().doc(cityId), valid, tx);
  },

  async delete(cityId, { tx } = {}) {
    if (tx) tx.delete(cities().doc(cityId));
    else await cities().doc(cityId).delete();
  },
};
