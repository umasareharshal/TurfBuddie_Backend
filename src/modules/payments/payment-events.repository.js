/**
 * `paymentEvents/{gateway}_{eventId}`: one document per webhook event, so a redelivered event
 * is processed once. Only ids, the type and the outcome are kept (no customer data).
 *
 *   status: processing -> processed | failed | rejected
 *     failed:   a temporary error; processed again on redelivery
 *     rejected: can never be processed (e.g. an order mismatch); an admin looks at `error`
 */
import { runTransaction } from '#src/core/db/transaction.js';
import { COLLECTIONS, collection } from '#src/infrastructure/collections.js';

/** A "processing" claim older than this is treated as abandoned (crashed instance). */
const STALE_CLAIM_MS = 5 * 60_000;

const events = () => collection(COLLECTIONS.PAYMENT_EVENTS);
const docId = (gateway, eventId) => `${gateway}_${eventId}`.replace(/\//g, '_').slice(0, 1400);

export const paymentEventsRepository = {
  /**
   * Claims an event for processing.
   * @returns {Promise<'claimed' | 'processed' | 'in_progress'>}
   *   claimed:     process it now
   *   processed:   done before (a redelivery)
   *   in_progress: another delivery is being processed right now (answer non-2xx so the
   *                gateway delivers it again later, in case that one fails)
   */
  async claim(gateway, eventId, { type, now = new Date() }) {
    const ref = events().doc(docId(gateway, eventId));
    return runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const data = snap.exists ? snap.data() : null;
      if (data?.status === 'processed' || data?.status === 'rejected') return 'processed';
      if (
        data?.status === 'processing' &&
        now.getTime() - new Date(data.updatedAt).getTime() < STALE_CLAIM_MS
      ) {
        return 'in_progress';
      }
      tx.set(ref, {
        gateway,
        eventId,
        type,
        status: 'processing',
        attempts: (data?.attempts ?? 0) + 1,
        receivedAt: data?.receivedAt ?? now.toISOString(),
        updatedAt: now.toISOString(),
      });
      return 'claimed';
    });
  },

  /** @param {{ status: 'processed' | 'failed' | 'rejected', outcome?: string, error?: string, ids?: object }} result */
  async finish(gateway, eventId, { status, outcome = null, error = null, ids = {} }) {
    await events()
      .doc(docId(gateway, eventId))
      .set(
        {
          status,
          outcome,
          error: error ? String(error).slice(0, 500) : null,
          ...ids,
          updatedAt: new Date().toISOString(),
        },
        { merge: true },
      );
  },
};
