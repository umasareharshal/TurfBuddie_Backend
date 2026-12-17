/**
 * Outgoing WhatsApp messages (bot replies and notifications). With WHATSAPP_DELIVERY=log
 * (DEV) messages are written to the server log instead of being sent.
 */
import { config } from '#src/config/index.js';
import { logger } from '#src/core/logger.js';
import { hellotick } from '#src/infrastructure/hellotick.js';
import { maskPhone, toE164India } from '#src/modules/users/phone.js';

/** "+91XXXXXXXXXX" for any stored format, or null. */
export const whatsappNumber = (phone) => toE164India(phone);

/** Message id from a HelloTick response, when it returns one (shapes vary). */
const messageIdOf = (response) =>
  response?.messageId ??
  response?.message_id ??
  response?.id ??
  response?.data?.id ??
  response?.messages?.[0]?.id ??
  null;

/** @returns {Promise<{ ok: boolean, messageId?: string | null, dryRun?: boolean, error?: string }>} never throws */
export async function sendWhatsAppText(phone, message, { log = logger, event = 'message' } = {}) {
  const to = whatsappNumber(phone);
  if (!to) return { ok: false, error: 'No valid phone number' };
  if (config.whatsapp.delivery === 'log') {
    log.info({ to: maskPhone(to), event, message }, 'WhatsApp message (WHATSAPP_DELIVERY=log)');
    return { ok: true, dryRun: true, messageId: null };
  }
  try {
    const response = await hellotick.sendText({ phone: to, message });
    return { ok: true, messageId: messageIdOf(response) };
  } catch (err) {
    log.warn({ err, to: maskPhone(to), event }, 'WhatsApp message failed');
    return { ok: false, error: err.message };
  }
}

/**
 * Approved template with body variables {{1}}, {{2}}, ... in order.
 * @returns {Promise<{ ok: boolean, messageId?: string | null, dryRun?: boolean, error?: string }>} never throws
 */
export async function sendWhatsAppTemplate(
  phone,
  name,
  bodyParams,
  { log = logger, event = 'template' } = {},
) {
  const to = whatsappNumber(phone);
  if (!to) return { ok: false, error: 'No valid phone number' };
  const template = {
    name,
    language: { code: config.whatsapp.notifications.templateLanguage },
    components: [
      {
        type: 'body',
        parameters: bodyParams.map((text) => ({ type: 'text', text: String(text) })),
      },
    ],
  };
  if (config.whatsapp.delivery === 'log') {
    log.info(
      { to: maskPhone(to), event, template: name, bodyParams },
      'WhatsApp template (WHATSAPP_DELIVERY=log)',
    );
    return { ok: true, dryRun: true, messageId: null };
  }
  try {
    const response = await hellotick.sendTemplate({ phone: to, template });
    return { ok: true, messageId: messageIdOf(response) };
  } catch (err) {
    log.warn({ err, to: maskPhone(to), event, template: name }, 'WhatsApp template failed');
    return { ok: false, error: err.message };
  }
}
