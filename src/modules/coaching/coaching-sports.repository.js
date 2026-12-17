import { FieldValue } from 'firebase-admin/firestore';

import { fromQuery, fromSnapshot } from '#src/core/db/entity.js';
import { validateWrite } from '#src/core/db/write-validation.js';
import { ConflictError } from '#src/core/errors/index.js';
import { COLLECTIONS, collection } from '#src/infrastructure/collections.js';

import { normalizeSport, sportUpdateSchema, sportWriteSchema } from './coaching.model.js';

const sports = () => collection(COLLECTIONS.COACHING_SPORTS);

/** Display order: `order`, then name. */
const byOrder = (a, b) => (a.order ?? 0) - (b.order ?? 0) || (a.name ?? '').localeCompare(b.name);

export const coachingSportsRepository = {
  async findById(sportId) {
    return fromSnapshot(await sports().doc(sportId).get(), normalizeSport);
  },

  /** All sports (active and inactive), in display order. */
  async list() {
    return fromQuery(await sports().get(), normalizeSport).sort(byOrder);
  },

  /** The sport id is the slug of its name, so the same sport cannot be added twice. */
  async create(sportId, data) {
    const valid = validateWrite(sportWriteSchema, data, 'coaching sport');
    try {
      await sports()
        .doc(sportId)
        .create({ ...valid, createdAt: FieldValue.serverTimestamp() });
    } catch (err) {
      if (err?.code === 6) throw new ConflictError('This sport already exists.');
      throw err;
    }
  },

  async update(sportId, data) {
    const valid = validateWrite(sportUpdateSchema, data, 'coaching sport update');
    await sports().doc(sportId).update(valid);
  },
};
