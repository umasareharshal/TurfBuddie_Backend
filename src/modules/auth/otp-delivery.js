/**
 * Delivers a login code.
 *   OTP_DELIVERY=whatsapp  WhatsApp authentication template through HelloTick (default)
 *   OTP_DELIVERY=log       writes the code to the server log, for local / DEV testing without
 *                          WhatsApp. Refused in production by the env validation.
 */
import { config } from '#src/config/index.js';
import { AppError } from '#src/core/errors/index.js';
import { logger } from '#src/core/logger.js';
import { hellotick } from '#src/infrastructure/hellotick.js';
import { maskPhone } from '#src/modules/users/phone.js';

/** Throws AppError(500) when WhatsApp delivery is not configured. */
export function assertDeliveryConfigured() {
  if (config.otp.delivery === 'log') return;
  if (!config.hellotick.apiKey || !config.hellotick.otpTemplate.name) {
    throw new AppError('WhatsApp login is not configured.', 500, 'CONFIG_ERROR');
  }
}

/** @returns {Promise<void>} rejects when the message could not be sent */
export async function deliverOtp(phone, code) {
  if (config.otp.delivery === 'log') {
    logger.warn(
      { phone: maskPhone(phone), code },
      'OTP_DELIVERY=log: WhatsApp login code (DEV only, not sent)',
    );
    return;
  }

  const { name, language, hasButton } = config.hellotick.otpTemplate;
  // Authentication templates carry the code in the body and usually in a copy-code button.
  const components = [{ type: 'body', parameters: [{ type: 'text', text: code }] }];
  if (hasButton) {
    components.push({
      type: 'button',
      sub_type: 'url',
      index: 0,
      parameters: [{ type: 'text', text: code }],
    });
  }
  await hellotick.sendTemplate({
    phone,
    template: { name, language: { code: language }, components },
  });
}
