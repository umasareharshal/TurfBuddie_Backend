/**
 * Sends one of the app's real emails (coach "profile approved") with sample data, through the app's own mailer, to check that email delivery works.
 *
 *   npm run email:test                          to SMTP_USER, SMTP settings from .env.production
 *   npm run email:test -- someone@example.com   to that address
 *   npm run email:test -- --env development     SMTP settings from .env.development (Ethereal)
 *
 * Only the SMTP_* and EMAIL_DELIVERY values are taken from the chosen file; the rest of the
 * config comes from .env.development, so it runs even while production is not fully set up.
 * The sample emails contain dummy links only.
 */
/* eslint-disable no-console */
import path from 'node:path';

import dotenv from 'dotenv';

const args = process.argv.slice(2);
const envIdx = args.indexOf('--env');
const envName = envIdx >= 0 ? args[envIdx + 1] : 'production';
const to = args.find((a, i) => a.includes('@') && i !== envIdx + 1);

const file = path.resolve(process.cwd(), `.env.${envName}`);
const parsed = dotenv.config({ path: file, processEnv: {}, quiet: true }).parsed;
if (!parsed) {
  console.error(`Cannot read ${file}`);
  process.exit(1);
}
for (const key of [
  'EMAIL_DELIVERY',
  'SMTP_HOST',
  'SMTP_PORT',
  'SMTP_USER',
  'SMTP_PASSWORD',
  'SMTP_FROM',
]) {
  if (parsed[key] !== undefined) process.env[key] = parsed[key];
}
process.env.NODE_ENV = 'development';

const { config } = await import('#src/config/index.js');
const { coachEmails } = await import('#src/modules/coaching/coach-emails.js');

const smtp = config.email.smtp;
const recipient = to ?? smtp.user;
console.log(`Using .env.${envName}: ${smtp.host}:${smtp.port} as ${smtp.user}, from ${smtp.from}`);
console.log(`Sending to ${recipient} (delivery: ${config.email.delivery})\n`);

let failed = 0;

const errors = [];
const log = { warn: ({ err }) => errors.push(err) };
const sent = await coachEmails.approved(log, {
  to: recipient,
  name: 'Test Coach',
  passwordLink: 'https://example.com/set-password/test',
});
if (sent) console.log('OK    coach email ("Your TurfBuddie coach profile is live")');
else {
  failed += 1;
  console.log(`FAIL  coach email: ${errors[0]?.message ?? 'unknown error'}`);
}

console.log(
  failed
    ? `\n${failed} email(s) failed.`
    : `\nBoth sent. Check the inbox (and spam) of ${recipient}.`,
);
process.exit(failed ? 1 : 0);
