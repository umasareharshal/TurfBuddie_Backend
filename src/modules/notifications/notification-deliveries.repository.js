/**
 * `notificationDeliveries/{orderId}_{event}_{recipientIndex}_{channel}`: one document per
 * notification we tried to send, so a retried webhook or a repeated call never messages the
 * same person twice. `claim()` reserves a delivery in a transaction before anything is sent.
 *
 * status: sending -> sent | failed | skipped (channel off, no email / phone, not configured).
 * A failed delivery may be claimed again (up to MAX_ATTEMPTS); a "sending" one that is older
 * than STALE_MS (the process died mid-send) too.
 */
import { fromQuery } from '#src/core/db/entity.js';
import { readDoc, readQuery, runTransaction, setDoc } from '#src/core/db/transaction.js';
import { COLLECTIONS, collection } from '#src/infrastructure/collections.js';

const MAX_ATTEMPTS = 3;
const STALE_MS = 5 * 60_000;
const deliveries = () => collection(COLLECTIONS.NOTIFICATION_DELIVERIES);

export const deliveryId = (orderId, event, recipientIndex, channel) =>
  `${orderId}_${event}_${recipientIndex}_${channel}`;

const normalize = (data) => ({ ...data });

export const notificationDeliveriesRepository = {
  /**
   * @param {string} id
   * @param {{ orderId: string, event: string, recipientIndex: number, recipientRole: string,
   *           channel: string }} base
   * @returns {Promise<{ claimed: boolean, status?: string }>}
   */
  async claim(id, base, now = new Date()) {
    return runTransaction(async (tx) => {
      const snap = await readDoc(deliveries().doc(id), tx);
      const prev = snap.exists ? snap.data() : null;
      if (prev) {
        const age = now.getTime() - Date.parse(prev.updatedAt ?? 0);
        const retryable =
          (prev.status === 'failed' && (prev.attempts ?? 0) < MAX_ATTEMPTS) ||
          (prev.status === 'sending' && age > STALE_MS);
        if (!retryable) return { claimed: false, status: prev.status };
      }
      await setDoc(
        deliveries().doc(id),
        {
          ...base,
          status: 'sending',
          attempts: (prev?.attempts ?? 0) + 1,
          createdAt: prev?.createdAt ?? now.toISOString(),
          updatedAt: now.toISOString(),
        },
        tx,
      );
      return { claimed: true };
    });
  },

  /** Records the outcome of a claimed delivery. */
  async complete(id, result, now = new Date()) {
    await setDoc(
      deliveries().doc(id),
      {
        status: result.status,
        messageId: result.messageId ?? null,
        template: result.template ?? null,
        dryRun: Boolean(result.dryRun),
        reason: result.reason ?? null,
        error: result.error ? String(result.error).slice(0, 300) : null,
        updatedAt: now.toISOString(),
        ...(result.status === 'sent' && { sentAt: now.toISOString() }),
      },
      null,
      { merge: true },
    );
  },

  /** Every delivery of an order (single-field query, no index needed). */
  async listByOrder(orderId) {
    return fromQuery(await readQuery(deliveries().where('orderId', '==', orderId)), normalize);
  },
};
