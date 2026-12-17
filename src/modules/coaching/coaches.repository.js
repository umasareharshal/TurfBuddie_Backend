import { FieldValue } from 'firebase-admin/firestore';

import { fromQuery, fromSnapshot } from '#src/core/db/entity.js';
import { readDoc, readQuery, setDoc, updateDoc } from '#src/core/db/transaction.js';
import { validateWrite } from '#src/core/db/write-validation.js';
import { COLLECTIONS, collection } from '#src/infrastructure/collections.js';

import {
  COACH_STATUS,
  coachUpdateSchema,
  coachWriteSchema,
  idDocAccessWriteSchema,
  normalizeCoach,
} from './coaching.model.js';

const coaches = () => collection(COLLECTIONS.COACHES);

export const coachesRepository = {
  async findById(coachId, { tx } = {}) {
    return fromSnapshot(await readDoc(coaches().doc(coachId), tx), normalizeCoach);
  },

  /** The coach profile linked to a login (set when the coach is approved). */
  async findByUid(uid, { tx } = {}) {
    const snap = await readQuery(coaches().where('uid', '==', uid).limit(1), tx);
    return fromQuery(snap, normalizeCoach)[0] ?? null;
  },

  /** Every coach document using this email (emails are stored lower-case). */
  async listByEmail(email, { tx } = {}) {
    const snap = await readQuery(coaches().where('email', '==', email.toLowerCase()), tx);
    return fromQuery(snap, normalizeCoach);
  },

  /** @param {string} status one of COACH_STATUS */
  async listByStatus(status, { tx } = {}) {
    const snap = await readQuery(coaches().where('status', '==', status), tx);
    return fromQuery(snap, normalizeCoach);
  },

  async listApproved(options) {
    return this.listByStatus(COACH_STATUS.APPROVED, options);
  },

  async listAll({ tx } = {}) {
    return fromQuery(await readQuery(coaches(), tx), normalizeCoach);
  },

  async listByCity(cityId, { tx } = {}) {
    const snap = await readQuery(coaches().where('cityId', '==', cityId), tx);
    return fromQuery(snap, normalizeCoach);
  },

  /** Coaches whose ID file is due for deletion (single-field range query, no composite index). */
  async listIdDocsDue(now) {
    const snap = await coaches().where('idDocDeleteAfter', '<=', now).get();
    return fromQuery(snap, normalizeCoach).filter((c) => c.idDocPath);
  },

  /** New document id, for uploads that need it before the document is written. */
  newId() {
    return coaches().doc().id;
  },

  /** @returns {Promise<string>} the coach id */
  async create(coachId, data, { tx } = {}) {
    const valid = validateWrite(coachWriteSchema, data, 'coach');
    const now = FieldValue.serverTimestamp();
    await setDoc(coaches().doc(coachId), { ...valid, createdAt: now, updatedAt: now }, tx);
    return coachId;
  },

  async update(coachId, data, { tx } = {}) {
    const valid = validateWrite(coachUpdateSchema, data, 'coach update');
    await updateDoc(
      coaches().doc(coachId),
      { ...valid, updatedAt: FieldValue.serverTimestamp() },
      tx,
    );
  },

  /** Records that an admin opened, uploaded, replaced or deleted a coach's ID file. */
  async logIdDocAccess({ coachId, adminUid, action }) {
    const valid = validateWrite(
      idDocAccessWriteSchema,
      { coachId, adminUid, action },
      'ID document access log',
    );
    await collection(COLLECTIONS.COACH_ID_DOC_ACCESS_LOGS)
      .doc()
      .set({ ...valid, at: FieldValue.serverTimestamp() });
  },
};
