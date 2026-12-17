/**
 * `payments/{paymentId}`: see payment.model.js. Queries use single fields only, so no composite
 * Firestore index is needed.
 */
import { fromQuery, fromSnapshot } from '#src/core/db/entity.js';
import { readDoc, readQuery, setDoc, updateDoc } from '#src/core/db/transaction.js';
import { validateWrite } from '#src/core/db/write-validation.js';
import { COLLECTIONS, collection } from '#src/infrastructure/collections.js';

import { normalizePayment, paymentUpdateSchema, paymentWriteSchema } from './payment.model.js';

const payments = () => collection(COLLECTIONS.PAYMENTS);

export const paymentsRepository = {
  /** A new id, so a caller can reference the payment before it is written. */
  newId: () => payments().doc().id,

  async findById(paymentId, { tx } = {}) {
    return fromSnapshot(await readDoc(payments().doc(paymentId), tx), normalizePayment);
  },

  async findByGatewayOrderId(gateway, gatewayOrderId, { tx } = {}) {
    const found = fromQuery(
      await readQuery(payments().where('gatewayOrderId', '==', gatewayOrderId).limit(5), tx),
      normalizePayment,
    );
    return found.find((p) => p.gateway === gateway) ?? null;
  },

  async findByGatewayPaymentId(gateway, gatewayPaymentId, { tx } = {}) {
    const found = fromQuery(
      await readQuery(payments().where('gatewayPaymentId', '==', gatewayPaymentId).limit(5), tx),
      normalizePayment,
    );
    return found.find((p) => p.gateway === gateway) ?? null;
  },

  /** Every payment made for one thing (a split group, a trial...). */
  async listByReference(purpose, referenceId, { tx } = {}) {
    const found = fromQuery(
      await readQuery(payments().where('referenceId', '==', referenceId), tx),
      normalizePayment,
    );
    return found.filter((p) => p.purpose === purpose);
  },

  async listByStatus(status, { limit = 200 } = {}) {
    return fromQuery(
      await payments().where('status', '==', status).limit(limit).get(),
      normalizePayment,
    );
  },

  async listWithOpenRefunds({ limit = 200 } = {}) {
    return fromQuery(
      await payments().where('hasOpenRefund', '==', true).limit(limit).get(),
      normalizePayment,
    );
  },

  async create(paymentId, data, { tx } = {}) {
    const valid = validateWrite(paymentWriteSchema, data, 'payment');
    await setDoc(payments().doc(paymentId), valid, tx);
    return paymentId;
  },

  async update(paymentId, patch, { tx } = {}) {
    const valid = validateWrite(paymentUpdateSchema, patch, 'payment update');
    await updateDoc(payments().doc(paymentId), valid, tx);
  },
};
