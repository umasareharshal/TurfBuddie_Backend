/**
 * Push notifications for coaching, Fill My Squad, tournaments and reminders. (Turf booking
 * pushes go through order-notifications.js, next to WhatsApp and email.)
 *
 *   pushNotifications.send(event, recipients, message, { once, ref, log })
 *
 * recipients: `{ uid?, phone?, kind? }` (see push-recipients.js); duplicates and empty ones are
 * dropped. `once`: a key that makes the push at most once per recipient (webhook retries, a job
 * that runs again); it is claimed in notificationDeliveries as
 * `push_{once}_{uid or phone}`. Without `once` the caller decides when to send (it already
 * does for the WhatsApp message of the same event).
 *
 * Never throws and is safe to leave un-awaited: a push must never affect a booking or payment.
 */
import { logger } from '#src/core/logger.js';

import { notificationDeliveriesRepository } from './notification-deliveries.repository.js';
import { pushProvider } from './providers/push.provider.js';

const keyOf = (r) => r.uid || r.phone || null;

async function sendOne(event, recipient, message, { once, ref, log }) {
  const key = keyOf(recipient);
  const id = once ? `push_${once}_${key}` : null;
  if (id) {
    const claim = await notificationDeliveriesRepository.claim(id, {
      event,
      channel: 'push',
      recipientUid: recipient.uid ?? null,
      ...ref,
    });
    if (!claim.claimed) return { recipient: key, status: 'duplicate', previous: claim.status };
  }
  // The `once` key also names the stored notification ({once}:{uid}), so a retry of a failed
  // delivery never adds a second copy to the recipient's list.
  const result = await pushProvider.send({
    to: recipient,
    ...message,
    event,
    ref,
    inboxKey: once,
    log,
  });
  if (id) {
    await notificationDeliveriesRepository
      .complete(id, result)
      .catch((err) => log.warn({ err, id }, 'Could not record a push delivery'));
  }
  return { recipient: key, ...result };
}

export const pushNotifications = {
  /**
   * @param {string} event
   * @param {Array<{ uid?: string | null, phone?: string | null, kind?: 'user' | 'owner',
   *                  role?: 'user' | 'owner' | 'coach' | 'admin' } | null>} recipients
   * @param {{ title: string, body: string, data?: Record<string, unknown> }} message
   * @param {{ once?: string | null, ref?: Record<string, unknown>, log?: object }} [options]
   * @returns {Promise<object[]>}
   */
  async send(event, recipients, message, { once = null, ref = {}, log = logger } = {}) {
    try {
      const seen = new Set();
      const list = recipients.filter((r) => {
        const key = r && keyOf(r);
        if (!key || seen.has(key)) return false;
        seen.add(key);
        return true;
      });
      if (!list.length) return [];
      const results = await Promise.all(
        list.map((r) =>
          sendOne(event, r, message, { once, ref, log }).catch((err) => ({
            recipient: keyOf(r),
            status: 'failed',
            error: err?.message ?? String(err),
          })),
        ),
      );
      const deliveries = results.map(
        (r) => `${r.status}${r.reason ? `(${r.reason})` : ''}${r.dryRun ? '(dry run)' : ''}`,
      );
      const level = results.some((r) => r.status === 'failed') ? 'warn' : 'info';
      log[level]({ event, ...ref, deliveries }, 'Push notifications');
      return results;
    } catch (err) {
      log.error({ err, event }, 'Push notifications crashed');
      return [];
    }
  },
};
