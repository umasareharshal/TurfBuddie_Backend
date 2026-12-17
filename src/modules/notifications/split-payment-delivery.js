/**
 * SPLIT_PAYMENT_DELIVERY=log: split / group payment messages (pay links, refund notices) are
 * not sent by WhatsApp or email. Each one is written to the log instead, one line per member.
 *
 * In development the line has the member's name, phone, email and payment URL so a test
 * payment can be followed by hand. Everywhere else personal details are masked and the URL is
 * left out (personal information and payment URLs stay in development logs only).
 */
import { config } from '#src/config/index.js';
import { maskPhone } from '#src/modules/users/phone.js';

/** True when split / group payment messages must only be logged. */
export const splitPaymentLogOnly = () => config.notifications.splitPaymentDelivery === 'log';

const maskEmail = (email) => (email ? email.replace(/^(.).*(@.*)$/, '$1***$2') : null);

/**
 * @param {import('pino').Logger} log
 * @param {string} message  what would have been sent, e.g. 'Split payment link'
 * @param {{ name?: string, phone?: string, email?: string | null }} member
 * @param {Record<string, unknown>} fields  ids and amounts (safe anywhere)
 * @param {string | null} [url]  payment URL (development only)
 */
export function logUnsentSplitMessage(log, message, member, fields, url = null) {
  const contact = config.isDevelopment
    ? {
        memberName: member.name ?? null,
        phone: member.phone || null,
        email: member.email || null,
        ...(url && { paymentUrl: url }),
      }
    : { phone: maskPhone(member.phone), email: maskEmail(member.email) };
  log.info({ ...fields, ...contact }, `${message} NOT SENT (SPLIT_PAYMENT_DELIVERY=log)`);
}
