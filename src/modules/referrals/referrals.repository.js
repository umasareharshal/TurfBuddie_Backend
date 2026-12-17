import { FieldValue } from 'firebase-admin/firestore';
import { z } from 'zod';

import { fromQuery } from '#src/core/db/entity.js';
import { fields } from '#src/core/db/fields.js';
import { readQuery, setDoc } from '#src/core/db/transaction.js';
import { validateWrite } from '#src/core/db/write-validation.js';
import { COLLECTIONS, collection } from '#src/infrastructure/collections.js';

const referralReadSchema = z.object({
  referrerId: fields.string(),
  refereeId: fields.string(),
  code: fields.string(),
  status: fields.lower(),
  timestamp: fields.date(),
});

export const normalizeReferral = (data) => referralReadSchema.parse(data);

export const referralWriteSchema = z
  .object({
    referrerId: z.string().min(1),
    refereeId: z.string().min(1),
    code: z.string().trim().min(1),
    status: z.enum(['pending', 'completed']),
  })
  .strict();

const referrals = () => collection(COLLECTIONS.REFERRALS);

export const referralsRepository = {
  async listByReferrer(referrerId, { tx } = {}) {
    const snap = await readQuery(referrals().where('referrerId', '==', referrerId), tx);
    return fromQuery(snap, normalizeReferral);
  },

  /** The referral that brought this user in, if any. */
  async findByReferee(refereeId, { tx } = {}) {
    const snap = await readQuery(referrals().where('refereeId', '==', refereeId).limit(1), tx);
    return fromQuery(snap, normalizeReferral)[0] ?? null;
  },

  async create(data, { id, tx } = {}) {
    const valid = validateWrite(referralWriteSchema, data, 'referral');
    const ref = id ? referrals().doc(id) : referrals().doc();
    await setDoc(ref, { ...valid, timestamp: FieldValue.serverTimestamp() }, tx);
    return ref.id;
  },
};
