import { FieldValue } from 'firebase-admin/firestore';

import { fromQuery, fromSnapshot } from '#src/core/db/entity.js';
import { readDoc, readQuery, setDoc, updateDoc } from '#src/core/db/transaction.js';
import { validateWrite } from '#src/core/db/write-validation.js';
import { COLLECTIONS, collection } from '#src/infrastructure/collections.js';

import { phoneVariants } from '#src/modules/users/phone.js';

import { normalizeOwner, ownerUpdateSchema, ownerWriteSchema } from './owner.model.js';

const owners = () => collection(COLLECTIONS.OWNERS);

export const ownersRepository = {
  async findById(uid, { tx } = {}) {
    return fromSnapshot(await readDoc(owners().doc(uid), tx), normalizeOwner);
  },

  async list({ tx } = {}) {
    return fromQuery(await readQuery(owners(), tx), normalizeOwner);
  },

  /** Emails are matched lower-cased and trimmed, like the existing v1 owner lookup. */
  async findByEmail(email, { tx } = {}) {
    const normalized = String(email ?? '')
      .trim()
      .toLowerCase();
    if (!normalized) return null;
    const query = owners().where('email', '==', normalized).limit(1);
    return fromQuery(await readQuery(query, tx), normalizeOwner)[0] ?? null;
  },

  /** First owner whose `mobile`, `phone` or `phoneNumber` holds this number, or null. */
  async findByPhone(phone, { tx } = {}) {
    const variants = phoneVariants(phone);
    if (!variants.length) return null;
    for (const field of ['mobile', 'phone', 'phoneNumber']) {
      const snap = await readQuery(owners().where(field, 'in', variants).limit(1), tx);
      const match = fromQuery(snap, normalizeOwner)[0];
      if (match) return match;
    }
    return null;
  },

  async create(data, { tx } = {}) {
    const valid = validateWrite(ownerWriteSchema, data, 'owner');
    await setDoc(
      owners().doc(valid.uid),
      { role: 'owner', createdAt: FieldValue.serverTimestamp(), ...valid },
      tx,
    );
    return valid.uid;
  },

  async update(uid, patch, { tx } = {}) {
    const valid = validateWrite(ownerUpdateSchema, patch, 'owner update');
    await updateDoc(owners().doc(uid), valid, tx);
  },

  /**
   * Drops push tokens saved on the profile that FCM reported as dead: from `fcmTokens[]` and
   * the single `fcmToken`. Field sentinels only, so it skips the profile schema.
   */
  async removeFcmTokens(uid, dead, raw = {}) {
    const patch = {};
    if (Array.isArray(raw.fcmTokens) && raw.fcmTokens.some((t) => dead.includes(t))) {
      patch.fcmTokens = FieldValue.arrayRemove(...dead);
    }
    if (dead.includes(raw.fcmToken)) patch.fcmToken = FieldValue.delete();
    if (Object.keys(patch).length) await updateDoc(owners().doc(uid), patch);
  },
};
