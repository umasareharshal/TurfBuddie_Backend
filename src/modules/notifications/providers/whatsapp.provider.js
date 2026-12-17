/**
 * WhatsApp channel (HelloTick) for order notifications. Sends the approved template when one
 * is configured, otherwise plain text. Never throws: returns what happened.
 *
 *   skipped  channel off (ENABLE_WHATSAPP_NOTIFICATIONS=false), no phone, or HelloTick not
 *            configured (no HELLOTICK_API_KEY while WHATSAPP_DELIVERY=hellotick)
 *   sent     accepted by HelloTick (or logged, WHATSAPP_DELIVERY=log: dryRun)
 *   failed   HelloTick error (logged)
 */
import { config } from '#src/config/index.js';
import { logger } from '#src/core/logger.js';
import { sendWhatsAppTemplate, sendWhatsAppText } from '#src/modules/whatsapp/whatsapp-sender.js';

/** @typedef {{ status: 'sent' | 'skipped' | 'failed', messageId?: string | null, dryRun?: boolean, reason?: string, error?: string, template?: string | null }} ChannelResult */

export const whatsappProvider = {
  channel: 'whatsapp',

  /** Why the channel cannot send right now, or null when it can. */
  unavailableReason() {
    if (!config.notifications.whatsapp.enabled) return 'disabled';
    if (config.whatsapp.delivery !== 'log' && !config.hellotick.apiKey) {
      return 'HELLOTICK_API_KEY not set';
    }
    return null;
  },

  /**
   * @param {{ phone?: string | null, template?: { name?: string | null, params: unknown[] },
   *           text: string, event: string, log?: object }} message
   * @returns {Promise<ChannelResult>}
   */
  async send({ phone, template, text, event, log = logger }) {
    const reason = whatsappProvider.unavailableReason() ?? (phone ? null : 'no phone number');
    if (reason) return { status: 'skipped', reason };
    const name = template?.name || null;
    const result = name
      ? await sendWhatsAppTemplate(phone, name, template.params, { log, event })
      : await sendWhatsAppText(phone, text, { log, event });
    if (!result.ok) return { status: 'failed', error: result.error ?? 'failed', template: name };
    return {
      status: 'sent',
      messageId: result.messageId ?? null,
      dryRun: Boolean(result.dryRun),
      template: name,
    };
  },
};
