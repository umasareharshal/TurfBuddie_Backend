/**
 * Push channel (Firebase Cloud Messaging). Sends one notification to every device of one
 * person. Never throws: returns what happened (statuses as in whatsapp.provider.js).
 *
 *   skipped  push off (ENABLE_PUSH_NOTIFICATIONS=false), no account, or no device
 *   sent     FCM accepted it for at least one device (PUSH_DELIVERY=log: logged, dryRun)
 *   failed   FCM refused it for every device, or could not be reached
 *
 * Tokens FCM reports as dead (app uninstalled, token rotated) are deleted, so they are not
 * tried again.
 */
import { config } from '#src/config/index.js';
import { logger } from '#src/core/logger.js';
import { getAdminMessaging } from '#src/infrastructure/firebase.js';

import { inboxService, roleOf } from '../inbox.service.js';
import { toDataPayload } from '../push-data.js';
import { resolvePushRecipient } from '../push-recipients.js';

/** FCM errors meaning the token will never work again. */
const DEAD_TOKEN_CODES = new Set([
  'messaging/registration-token-not-registered',
  'messaging/invalid-registration-token',
]);

export { toDataPayload };

/** The FCM multicast message for these tokens. */
export function buildFcmMessage(tokens, { title, body, data, event }) {
  return {
    tokens,
    notification: { title, body },
    data: toDataPayload({ ...data, type: event }),
    android: {
      priority: 'high',
      notification: { channelId: config.notifications.push.androidChannelId, sound: 'default' },
    },
    apns: { payload: { aps: { sound: 'default' } } },
  };
}

export const pushProvider = {
  channel: 'push',

  unavailableReason() {
    return config.notifications.push.enabled ? null : 'disabled';
  },

  /**
   * Stores the notification in the recipient's in-app list (inbox.service.js), then pushes it
   * to their devices. The stored id goes out as `data.notificationId`, so the app can mark it
   * read when the push is opened. Stored even when the account has no device or push is off.
   *
   * @param {{ to: { uid?: string | null, phone?: string | null, kind?: 'user' | 'owner',
   *                 role?: 'user' | 'owner' | 'coach' | 'admin' },
   *           title: string, body: string, data?: Record<string, unknown>, event: string,
   *           ref?: Record<string, unknown>, log?: object }} message
   * @returns {Promise<import('./whatsapp.provider.js').ChannelResult & { devices?: number }>}
   */
  async send({ to, title, body, data = {}, event, ref = {}, log = logger }) {
    const off = pushProvider.unavailableReason();
    const store = inboxService.stores(event);
    if (off && !store) return { status: 'skipped', reason: off };
    try {
      const recipient = await resolvePushRecipient(to ?? {}, { withTokens: !off });
      const notificationId = recipient.uid
        ? await inboxService.record(
            recipient.uid,
            { role: roleOf(to ?? {}), event, title, body, data, ref },
            { log },
          )
        : null;
      if (off) return { status: 'skipped', reason: off };
      if (!recipient.uid) return { status: 'skipped', reason: 'no account' };
      if (!recipient.tokens.length) return { status: 'skipped', reason: 'no device' };

      if (notificationId) data = { ...data, notificationId };
      const message = buildFcmMessage(recipient.tokens, { title, body, data, event });
      if (config.notifications.push.delivery === 'log') {
        log.info(
          {
            event,
            uid: recipient.uid,
            devices: recipient.tokens.length,
            title,
            body,
            data: message.data,
          },
          'Push notification (PUSH_DELIVERY=log, not sent)',
        );
        return { status: 'sent', dryRun: true, devices: recipient.tokens.length };
      }

      const res = await getAdminMessaging().sendEachForMulticast(message);
      const dead = [];
      const errors = [];
      res.responses.forEach((r, i) => {
        if (r.success) return;
        const code = r.error?.code ?? 'unknown';
        if (DEAD_TOKEN_CODES.has(code)) dead.push(recipient.tokens[i]);
        else errors.push(code);
      });
      if (dead.length) {
        await recipient
          .prune(dead)
          .catch((err) => log.warn({ err, event }, 'Could not delete dead push tokens'));
      }
      if (res.successCount > 0) {
        return {
          status: 'sent',
          messageId: res.responses.find((r) => r.success)?.messageId ?? null,
          devices: res.successCount,
        };
      }
      if (!errors.length) return { status: 'skipped', reason: 'no valid device' };
      return { status: 'failed', error: [...new Set(errors)].join(', ') };
    } catch (err) {
      log.warn({ err, event }, 'Push notification failed');
      return { status: 'failed', error: err?.message ?? String(err) };
    }
  },
};
