import { FieldValue } from 'firebase-admin/firestore';

import { fromQuery, fromSnapshot } from '#src/core/db/entity.js';
import { readDoc, readQuery, setDoc, updateDoc } from '#src/core/db/transaction.js';
import { validateWrite } from '#src/core/db/write-validation.js';
import { COLLECTIONS, collection } from '#src/infrastructure/collections.js';

import { normalizeSession, sessionUpdateSchema, sessionWriteSchema } from './session.model.js';

const sessions = () => collection(COLLECTIONS.COACH_SESSIONS);
const stamp = () => FieldValue.serverTimestamp();
const byWhen = (a, b) => `${a.date} ${a.start}`.localeCompare(`${b.date} ${b.start}`);

export const sessionsRepository = {
  async findById(id, { tx } = {}) {
    return fromSnapshot(await readDoc(sessions().doc(id), tx), normalizeSession);
  },

  /** Every stored session of a coach, earliest first. */
  async listByCoach(coachId, { tx } = {}) {
    const snap = await readQuery(sessions().where('coachId', '==', coachId), tx);
    return fromQuery(snap, normalizeSession).sort(byWhen);
  },

  /** Stored sessions that include a student, earliest first. */
  async listByEnrollment(enrollmentId) {
    const snap = await sessions().where('enrollmentIds', 'array-contains', enrollmentId).get();
    return fromQuery(snap, normalizeSession).sort(byWhen);
  },

  newMakeupId: () => `m_${sessions().doc().id}`,

  async create(id, data, { tx } = {}) {
    const valid = validateWrite(sessionWriteSchema, data, 'coach session');
    await setDoc(sessions().doc(id), { ...valid, createdAt: stamp(), updatedAt: stamp() }, tx);
  },

  async update(id, data, { tx } = {}) {
    const valid = validateWrite(sessionUpdateSchema, data, 'coach session update');
    await updateDoc(sessions().doc(id), { ...valid, updatedAt: stamp() }, tx);
  },
};
