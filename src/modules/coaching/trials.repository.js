import { FieldValue } from 'firebase-admin/firestore';

import { fromQuery, fromSnapshot } from '#src/core/db/entity.js';
import { readDoc, readQuery, setDoc, updateDoc } from '#src/core/db/transaction.js';
import { validateWrite } from '#src/core/db/write-validation.js';
import { COLLECTIONS, collection } from '#src/infrastructure/collections.js';

import {
  TRIAL_SETTINGS_DEFAULTS,
  normalizeTrial,
  trialSettingsSchema,
  trialUpdateSchema,
  trialWriteSchema,
} from './trial.model.js';

const trials = () => collection(COLLECTIONS.COACH_TRIALS);
const lockRef = (coachId) => collection(COLLECTIONS.COACH_TRIAL_LOCKS).doc(coachId);
const settingsRef = () => collection(COLLECTIONS.COACHING_SETTINGS).doc('trials');

const byStart = (a, b) => (a.start?.getTime() ?? 0) - (b.start?.getTime() ?? 0);

export const trialsRepository = {
  async findById(trialId, { tx } = {}) {
    return fromSnapshot(await readDoc(trials().doc(trialId), tx), normalizeTrial);
  },

  /** Every trial of a coach (any status), earliest first. */
  async listByCoach(coachId, { tx } = {}) {
    const snap = await readQuery(trials().where('coachId', '==', coachId), tx);
    return fromQuery(snap, normalizeTrial).sort(byStart);
  },

  async listByUser(userUid, { tx } = {}) {
    const snap = await readQuery(trials().where('userUid', '==', userUid), tx);
    return fromQuery(snap, normalizeTrial).sort(byStart);
  },

  async listByStatus(status) {
    return fromQuery(await trials().where('status', '==', status).get(), normalizeTrial).sort(
      byStart,
    );
  },

  async listAll() {
    return fromQuery(await trials().get(), normalizeTrial).sort(byStart);
  },

  newId() {
    return trials().doc().id;
  },

  async create(trialId, data, { tx } = {}) {
    const valid = validateWrite(trialWriteSchema, data, 'coach trial');
    const now = FieldValue.serverTimestamp();
    await setDoc(trials().doc(trialId), { ...valid, createdAt: now, updatedAt: now }, tx);
  },

  async update(trialId, data, { tx } = {}) {
    const valid = validateWrite(trialUpdateSchema, data, 'coach trial update');
    await updateDoc(
      trials().doc(trialId),
      { ...valid, updatedAt: FieldValue.serverTimestamp() },
      tx,
    );
  },

  /**
   * Serialises trial changes per coach: read it FIRST in a transaction and `touchCoachLock` it
   * last, so two customers picking the same time cannot both get it.
   */
  readCoachLock(coachId, tx) {
    return tx.get(lockRef(coachId));
  },

  touchCoachLock(coachId, tx) {
    tx.set(lockRef(coachId), { at: FieldValue.serverTimestamp() });
  },

  /** Admin trial settings, defaults filled in. */
  async getSettings() {
    const snap = await settingsRef().get();
    const stored = snap.exists ? snap.data() : {};
    const merged = { ...TRIAL_SETTINGS_DEFAULTS };
    for (const key of Object.keys(TRIAL_SETTINGS_DEFAULTS)) {
      if (typeof stored[key] === 'number') merged[key] = stored[key];
    }
    return merged;
  },

  async saveSettings(settings) {
    const valid = validateWrite(trialSettingsSchema, settings, 'trial settings');
    await settingsRef().set({ ...valid, updatedAt: FieldValue.serverTimestamp() });
  },
};
