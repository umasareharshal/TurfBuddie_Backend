/**
 * In-memory stand-ins for the payments platform's Firestore repositories, for offline unit
 * tests that send Razorpay webhooks (every webhook goes through the platform's webhook service).
 * The `payments` store starts empty, so events fall through to the older handlers being tested;
 * the event store de-duplicates by event id like the real one.
 *
 *   vi.mock('#src/modules/payments/payment-events.repository.js', async () =>
 *     (await import('./fixtures/payment-platform-memory.js')).paymentEventsModule());
 *   vi.mock('#src/modules/payments/payments.repository.js', async () =>
 *     (await import('./fixtures/payment-platform-memory.js')).paymentsModule());
 *   vi.mock('#src/modules/payments/ledger.repository.js', async (importOriginal) =>
 *     (await import('./fixtures/payment-platform-memory.js')).ledgerModule(await importOriginal()));
 */
const events = new Map();
const ledger = new Map();
const payments = new Map();

export function paymentEventsModule() {
  return {
    paymentEventsRepository: {
      async claim(gateway, eventId) {
        const key = `${gateway}_${eventId}`;
        if (['processed', 'rejected'].includes(events.get(key))) return 'processed';
        if (events.get(key) === 'processing') return 'in_progress';
        events.set(key, 'processing');
        return 'claimed';
      },
      async finish(gateway, eventId, { status }) {
        events.set(`${gateway}_${eventId}`, status);
      },
    },
  };
}

/**
 * `payments` in memory, with the real write validation and normalization. Empty unless a test
 * creates payments (then events for them go to the platform instead of the older handlers).
 */
export async function paymentsModule() {
  const model = await import('#src/modules/payments/payment.model.js');
  const { toEntity } = await import('#src/core/db/entity.js');
  const { validateWrite } = await import('#src/core/db/write-validation.js');
  let seq = 0;
  const read = (id) =>
    payments.has(id)
      ? toEntity(id, structuredClone(payments.get(id)), model.normalizePayment)
      : null;
  const all = () => [...payments.keys()].map(read);
  return {
    paymentsRepository: {
      newId: () => `testPayment${String((seq += 1)).padStart(4, '0')}`,
      findById: async (id) => read(id),
      findByGatewayOrderId: async (gateway, orderId) =>
        all().find((p) => p.gateway === gateway && p.gatewayOrderId === orderId) ?? null,
      findByGatewayPaymentId: async (gateway, paymentId) =>
        all().find((p) => p.gateway === gateway && p.gatewayPaymentId === paymentId) ?? null,
      listByReference: async (purpose, referenceId) =>
        all().filter((p) => p.purpose === purpose && p.referenceId === referenceId),
      listByStatus: async (status) => all().filter((p) => p.status === status),
      listWithOpenRefunds: async () => all().filter((p) => p.hasOpenRefund),
      create: async (id, data) => {
        payments.set(id, structuredClone(validateWrite(model.paymentWriteSchema, data, 'payment')));
        return id;
      },
      update: async (id, patch) => {
        const valid = validateWrite(model.paymentUpdateSchema, patch, 'payment update');
        payments.set(id, { ...payments.get(id), ...structuredClone(valid) });
      },
    },
  };
}

/** The real entry builders, with entries kept in memory (by id, like the real collection). */
export function ledgerModule(original) {
  return {
    ...original,
    ledgerRepository: {
      async append(list) {
        for (const { id, ...entry } of list) ledger.set(id, entry);
      },
    },
  };
}

/** Ledger entries written so far, optionally for one reference (order id). */
export function ledgerEntries(referenceId) {
  return [...ledger.entries()]
    .map(([id, e]) => ({ id, ...e }))
    .filter((e) => !referenceId || e.referenceId === referenceId);
}

/** Forget processed event ids, payments and ledger entries (between test cases). */
export function resetPaymentEvents() {
  events.clear();
  ledger.clear();
  payments.clear();
}
