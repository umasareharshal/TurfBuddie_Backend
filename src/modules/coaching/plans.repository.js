import { FieldValue } from 'firebase-admin/firestore';

import { fromQuery, fromSnapshot } from '#src/core/db/entity.js';
import { readDoc, readQuery, setDoc, updateDoc } from '#src/core/db/transaction.js';
import { validateWrite } from '#src/core/db/write-validation.js';
import { COLLECTIONS, collection } from '#src/infrastructure/collections.js';

import {
  PLAN_SETTINGS_DEFAULTS,
  enrollmentUpdateSchema,
  enrollmentWriteSchema,
  financeWriteSchema,
  normalizeEnrollment,
  normalizeFinance,
  normalizePlan,
  normalizePlanPayment,
  planPaymentUpdateSchema,
  planPaymentWriteSchema,
  planSettingsSchema,
  planUpdateSchema,
  planWriteSchema,
} from './plan.model.js';

const plans = () => collection(COLLECTIONS.COACH_PLANS);
const enrollments = () => collection(COLLECTIONS.COACH_ENROLLMENTS);
const payments = () => collection(COLLECTIONS.COACH_PLAN_PAYMENTS);
const finances = () => collection(COLLECTIONS.COACH_FINANCES);
const settingsRef = () => collection(COLLECTIONS.COACHING_SETTINGS).doc('plans');

const byCreated = (a, b) => (a.createdAt?.getTime() ?? 0) - (b.createdAt?.getTime() ?? 0);
const stamp = () => FieldValue.serverTimestamp();

async function create(ref, schema, data, label, tx) {
  const valid = validateWrite(schema, data, label);
  await setDoc(ref, { ...valid, createdAt: stamp(), updatedAt: stamp() }, tx);
}

async function update(ref, schema, data, label, tx) {
  const valid = validateWrite(schema, data, label);
  await updateDoc(ref, { ...valid, updatedAt: stamp() }, tx);
}

export const plansRepository = {
  // ---------------------------------------------------------------- plans

  async findPlan(planId, { tx } = {}) {
    return fromSnapshot(await readDoc(plans().doc(planId), tx), normalizePlan);
  },

  async listPlansByCoach(coachId, { tx } = {}) {
    const snap = await readQuery(plans().where('coachId', '==', coachId), tx);
    return fromQuery(snap, normalizePlan).sort(byCreated);
  },

  newPlanId: () => plans().doc().id,

  createPlan: (planId, data, { tx } = {}) =>
    create(plans().doc(planId), planWriteSchema, data, 'coach plan', tx),

  updatePlan: (planId, data, { tx } = {}) =>
    update(plans().doc(planId), planUpdateSchema, data, 'coach plan update', tx),

  // ---------------------------------------------------------------- enrollments

  async findEnrollment(id, { tx } = {}) {
    return fromSnapshot(await readDoc(enrollments().doc(id), tx), normalizeEnrollment);
  },

  async listEnrollmentsByCoach(coachId, { tx } = {}) {
    const snap = await readQuery(enrollments().where('coachId', '==', coachId), tx);
    return fromQuery(snap, normalizeEnrollment).sort(byCreated);
  },

  async listEnrollmentsByUser(userUid) {
    const snap = await enrollments().where('userUid', '==', userUid).get();
    return fromQuery(snap, normalizeEnrollment).sort(byCreated);
  },

  async listEnrollmentsByStatus(status) {
    const snap = await enrollments().where('status', '==', status).get();
    return fromQuery(snap, normalizeEnrollment).sort(byCreated);
  },

  async listAllEnrollments() {
    return fromQuery(await enrollments().get(), normalizeEnrollment).sort(byCreated);
  },

  newEnrollmentId: () => enrollments().doc().id,

  createEnrollment: (id, data, { tx } = {}) =>
    create(enrollments().doc(id), enrollmentWriteSchema, data, 'coach enrollment', tx),

  updateEnrollment: (id, data, { tx } = {}) =>
    update(enrollments().doc(id), enrollmentUpdateSchema, data, 'coach enrollment update', tx),

  // ---------------------------------------------------------------- payments

  async findPayment(id, { tx } = {}) {
    return fromSnapshot(await readDoc(payments().doc(id), tx), normalizePlanPayment);
  },

  async listPaymentsByEnrollment(enrollmentId) {
    const snap = await payments().where('enrollmentId', '==', enrollmentId).get();
    return fromQuery(snap, normalizePlanPayment).sort(byCreated);
  },

  async listPaymentsByCoach(coachId) {
    const snap = await payments().where('coachId', '==', coachId).get();
    return fromQuery(snap, normalizePlanPayment).sort(byCreated);
  },

  async listPaymentsByStatus(status) {
    const snap = await payments().where('status', '==', status).get();
    return fromQuery(snap, normalizePlanPayment).sort(byCreated);
  },

  async listPaymentsByTransferStatus(transferStatus) {
    const snap = await payments().where('transferStatus', '==', transferStatus).get();
    return fromQuery(snap, normalizePlanPayment).sort(byCreated);
  },

  async listAllPayments() {
    return fromQuery(await payments().get(), normalizePlanPayment).sort(byCreated);
  },

  newPaymentId: () => payments().doc().id,

  createPayment: (id, data, { tx } = {}) =>
    create(payments().doc(id), planPaymentWriteSchema, data, 'coach plan payment', tx),

  updatePayment: (id, data, { tx } = {}) =>
    update(payments().doc(id), planPaymentUpdateSchema, data, 'coach plan payment update', tx),

  // ---------------------------------------------------------------- finances

  async findFinance(coachId, { tx } = {}) {
    return fromSnapshot(await readDoc(finances().doc(coachId), tx), normalizeFinance);
  },

  async listFinances() {
    return fromQuery(await finances().get(), normalizeFinance);
  },

  /** Merges fields into `coachFinances/{coachId}` (created on first write). */
  async saveFinance(coachId, data, { tx } = {}) {
    const valid = validateWrite(financeWriteSchema, data, 'coach finances');
    const ref = finances().doc(coachId);
    const value = { ...valid, updatedAt: stamp() };
    if (tx) tx.set(ref, value, { merge: true });
    else await ref.set(value, { merge: true });
  },

  // ---------------------------------------------------------------- settings

  async getSettings() {
    const snap = await settingsRef().get();
    const stored = snap.exists ? snap.data() : {};
    const merged = { ...PLAN_SETTINGS_DEFAULTS };
    for (const key of Object.keys(PLAN_SETTINGS_DEFAULTS)) {
      if (typeof stored[key] === 'number') merged[key] = stored[key];
    }
    return merged;
  },

  async saveSettings(settings) {
    const valid = validateWrite(planSettingsSchema, settings, 'plan settings');
    await settingsRef().set({ ...valid, updatedAt: stamp() });
  },
};
