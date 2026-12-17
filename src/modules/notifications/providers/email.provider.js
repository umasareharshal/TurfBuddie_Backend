/**
 * Email channel for order notifications (SMTP through infrastructure/mailer.js). Never
 * throws: returns what happened (see whatsapp.provider.js for the statuses). A teammate
 * without an email address (optional in Split 'n Pay) is simply skipped.
 */
import { config } from '#src/config/index.js';
import { logger } from '#src/core/logger.js';
import { isEmailConfigured, sendEmail } from '#src/infrastructure/mailer.js';

const isEmail = (v) => typeof v === 'string' && /^\S+@\S+\.\S+$/.test(v.trim());

export const emailProvider = {
  channel: 'email',

  unavailableReason() {
    if (!config.notifications.email.enabled) return 'disabled';
    if (!isEmailConfigured()) return 'SMTP not configured';
    return null;
  },

  /**
   * @param {{ to?: string | null, subject: string, html: string, text: string, event: string,
   *           log?: object }} message
   * @returns {Promise<import('./whatsapp.provider.js').ChannelResult>}
   */
  async send({ to, subject, html, text, event, log = logger }) {
    const reason = emailProvider.unavailableReason() ?? (isEmail(to) ? null : 'no email address');
    if (reason) return { status: 'skipped', reason };
    try {
      const info = await sendEmail({ to: to.trim(), subject, html, text });
      return {
        status: 'sent',
        messageId: info?.messageId ?? null,
        dryRun: Boolean(info?.dryRun),
      };
    } catch (err) {
      log.warn({ err, event }, 'Email notification failed');
      return { status: 'failed', error: err?.message ?? String(err) };
    }
  },
};
