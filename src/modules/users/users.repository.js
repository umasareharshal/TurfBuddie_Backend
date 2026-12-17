import { FieldValue } from 'firebase-admin/firestore';

import { fromQuery, fromSnapshot } from '#src/core/db/entity.js';
import { readDoc, readQuery, setDoc, updateDoc } from '#src/core/db/transaction.js';
import { validateWrite } from '#src/core/db/write-validation.js';
import { COLLECTIONS, collection } from '#src/infrastructure/collections.js';

import { phoneVariants, toE164India } from './phone.js';
import { normalizeUser, userUpdateSchema, userWriteSchema } from './user.model.js';

const users = () => collection(COLLECTIONS.USERS);

async function firstMatch(query, tx) {
  return fromQuery(await readQuery(query.limit(1), tx), normalizeUser)[0] ?? null;
}

export const usersRepository = {
  async findById(uid, { tx } = {}) {
    return fromSnapshot(await readDoc(users().doc(uid), tx), normalizeUser);
  },

  async list({ tx } = {}) {
    return fromQuery(await readQuery(users(), tx), normalizeUser);
  },

  /** Referral codes are stored upper-case. */
  async findByReferralCode(code, { tx } = {}) {
    const normalized = String(code ?? '')
      .trim()
      .toUpperCase();
    if (!normalized) return null;
    return firstMatch(users().where('referralCode', '==', normalized), tx);
  },

  /**
   * Finds a user by phone number in any stored format: the verified `phoneE164` first,
   * then `mobile`, then the legacy `phone` / `phoneNumber` fields.
   */
  async findByPhone(phone, { tx } = {}) {
    const e164 = toE164India(phone);
    if (!e164) return null;
    const variants = phoneVariants(phone);
    return (
      (await firstMatch(users().where('phoneE164', '==', e164), tx)) ??
      (await firstMatch(users().where('mobile', 'in', variants), tx)) ??
      (await firstMatch(users().where('phone', 'in', variants), tx)) ??
      (await firstMatch(users().where('phoneNumber', 'in', variants), tx))
    );
  },

  /**
   * Every user whose `phoneE164` or `mobile` holds this number (distinct users).
   * Used by phone login to detect duplicate profiles. Legacy `phone`/`phoneNumber` fields are
   * not used here: they were never verified.
   */
  async listByPhone(phone, { tx } = {}) {
    const e164 = toE164India(phone);
    if (!e164) return [];
    const [exact, byMobile] = await Promise.all([
      readQuery(users().where('phoneE164', '==', e164), tx),
      readQuery(users().where('mobile', 'in', phoneVariants(phone)), tx),
    ]);
    const byId = new Map();
    for (const user of [
      ...fromQuery(exact, normalizeUser),
      ...fromQuery(byMobile, normalizeUser),
    ]) {
      byId.set(user.id, user);
    }
    return [...byId.values()];
  },

  /** Creates (or overwrites) the profile document for a Firebase Auth user. */
  async create(data, { tx } = {}) {
    const valid = validateWrite(userWriteSchema, data, 'user');
    await setDoc(users().doc(valid.uid), { createdAt: FieldValue.serverTimestamp(), ...valid }, tx);
    return valid.uid;
  },

  async update(uid, patch, { tx } = {}) {
    const valid = validateWrite(userUpdateSchema, patch, 'user update');
    await updateDoc(users().doc(uid), { ...valid, updatedAt: FieldValue.serverTimestamp() }, tx);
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
    if (Object.keys(patch).length) await updateDoc(users().doc(uid), patch);
  },
};
