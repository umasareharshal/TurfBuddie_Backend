/**
 * POST /api/hellotick/webhook: HelloTick delivers WhatsApp events here. Incoming messages
 * run the chatbot; every message id is handled once (HelloTick retries deliveries).
 */
import { logger } from '#src/core/logger.js';
import { maskPhone } from '#src/modules/users/phone.js';

import { chatbot } from './chatbot.js';
import { parseWebhook } from './whatsapp-payload.js';
import { whatsappRepository } from './whatsapp.repository.js';
import { sendWhatsAppText, whatsappNumber } from './whatsapp-sender.js';

export const SUPPORTED_EVENTS = Object.freeze([
  'message.received',
  'message.sent',
  'message.status.update',
  'contact.created',
  'contact.updated',
  'contact.deleted',
  'group.created',
  'group.updated',
  'group.deleted',
  'autoreply.created',
  'autoreply.updated',
  'autoreply.deleted',
]);

export const whatsappWebhookService = {
  /**
   * @returns {Promise<{ ok: true, supported: boolean, deduped?: true, skipped?: string }>}
   */
  async handle(body, log = logger, now = new Date()) {
    const message = parseWebhook(body);
    const supported = SUPPORTED_EVENTS.includes(message.event);
    if (message.event !== 'message.received') return { ok: true, supported };

    const phone = whatsappNumber(message.from);
    if (!phone) {
      log.warn({ event: message.event }, 'WhatsApp message without a usable phone number');
      return { ok: true, supported, skipped: 'no_phone' };
    }
    if (message.messageId && !(await whatsappRepository.markProcessed(message.messageId, now))) {
      return { ok: true, supported, deduped: true };
    }

    let result;
    try {
      const session = await whatsappRepository.getSession(phone);
      result = await chatbot.respond({ phone, text: message.text }, { session, now });
    } catch (err) {
      log.error({ err, from: maskPhone(phone) }, 'Chatbot failed');
      await sendWhatsAppText(phone, 'Sorry, something went wrong. Send *HI* to restart.', {
        log,
        event: 'bot_error',
      });
      return { ok: true, supported };
    }

    if (result.session) await whatsappRepository.saveSession(phone, result.session, now);
    for (const reply of result.replies) {
      await sendWhatsAppText(phone, reply, { log, event: `bot_${result.step}` });
    }
    await whatsappRepository.logStep(phone, result.step, now).catch((err) => {
      log.warn({ err }, 'Could not write the WhatsApp chat log');
    });
    log.info({ from: maskPhone(phone), step: result.step }, 'WhatsApp message handled');
    return { ok: true, supported };
  },
};
