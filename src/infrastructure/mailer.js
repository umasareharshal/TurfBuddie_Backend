/**
 * Outgoing email. EMAIL_DELIVERY=smtp sends through the configured SMTP server;
 * EMAIL_DELIVERY=log writes the email to the server log instead (DEV only).
 * DEV can use an Ethereal test SMTP account (smtp.ethereal.email): emails are captured, never
 * delivered, and the log shows a preview link for each one.
 */
import nodemailer from 'nodemailer';

import { config } from '#src/config/index.js';
import { AppError } from '#src/core/errors/index.js';
import { logger } from '#src/core/logger.js';

let transporter;

// Give up on the SMTP server after 10 s per step instead of nodemailer's defaults (up to 2
// minutes): requests that send an email (coach application, approval, ...) await it, so a
// blocked or slow server would otherwise keep the caller waiting.
export const SMTP_TIMEOUTS = Object.freeze({
  dnsTimeout: 10_000,
  connectionTimeout: 10_000,
  greetingTimeout: 10_000,
  socketTimeout: 10_000,
});

function smtp() {
  const { host, port, user, password } = config.email.smtp;
  if (!host || !user || !password)
    throw new AppError('Email is not configured', 500, 'CONFIG_ERROR');
  transporter ??= nodemailer.createTransport({
    host,
    port,
    secure: port === 465,
    auth: { user, pass: password },
    ...SMTP_TIMEOUTS,
  });
  return transporter;
}

/** True when emails can be sent (SMTP configured) or are only logged (EMAIL_DELIVERY=log). */
export function isEmailConfigured() {
  if (config.email.delivery === 'log') return true;
  const { host, user, password } = config.email.smtp;
  return Boolean(host && user && password);
}

/** `"Name" <address>` when EMAIL_FROM_NAME is set. */
function fromHeader() {
  const { from } = config.email.smtp;
  const name = config.email.fromName;
  if (!from || !name || from.includes('<')) return from;
  return `"${name.replace(/"/g, '')}" <${from}>`;
}

/**
 * @param {{ to: string, subject: string, html: string, text: string }} email
 * @returns {Promise<{ messageId: string | null, previewUrl?: string | null, dryRun?: boolean }>}
 */
export async function sendEmail({ to, subject, html, text }) {
  if (config.email.delivery === 'log') {
    logger.warn({ to, subject, text }, 'EMAIL_DELIVERY=log: email not sent (DEV only)');
    return { messageId: null, dryRun: true };
  }
  const info = await smtp().sendMail({
    from: fromHeader(),
    to,
    subject,
    html,
    text,
    ...(config.email.replyTo && { replyTo: config.email.replyTo }),
  });
  // Ethereal (test SMTP, DEV): nothing is delivered; open the preview link to see the email.
  const previewUrl = nodemailer.getTestMessageUrl(info) || null;
  if (previewUrl) logger.info({ to, subject, previewUrl }, 'Test email captured by Ethereal');
  return { messageId: info?.messageId ?? null, previewUrl };
}
