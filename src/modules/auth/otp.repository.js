/**
 * `whatsappOtps/{sha256(phone)}`: the pending login code of one phone number.
 *   { codeHash, expiresAt, attempts, lastSentAt, sendWindowStart, sendCount }  (times: epoch ms)
 * Only the backend reads or writes this collection; Firestore rules must deny client access.
 */
import { deleteDoc, readDoc, setDoc, updateDoc } from '#src/core/db/transaction.js';
import { COLLECTIONS, collection } from '#src/infrastructure/collections.js';

import { otpDocId } from './otp.js';

const ref = (phone) => collection(COLLECTIONS.WHATSAPP_OTPS).doc(otpDocId(phone));

export const otpRepository = {
  /** @returns {Promise<object | null>} the stored record */
  async find(phone, { tx } = {}) {
    const snap = await readDoc(ref(phone), tx);
    return snap.exists ? snap.data() : null;
  },

  async save(phone, record, { tx } = {}) {
    await setDoc(ref(phone), record, tx);
  },

  async setAttempts(phone, attempts, { tx } = {}) {
    await updateDoc(ref(phone), { attempts }, tx);
  },

  async delete(phone, { tx } = {}) {
    await deleteDoc(ref(phone), tx);
  },
};
