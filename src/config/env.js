import path from 'node:path';

import dotenv from 'dotenv';
import { z } from 'zod';

const NODE_ENVS = ['development', 'production', 'test'];
const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'];

const nodeEnv = process.env.NODE_ENV ?? 'development';

// Load `.env.<NODE_ENV>` (e.g. .env.development / .env.production).
// Values already present in process.env win, so the deployment platform can override the file.
dotenv.config({ path: path.resolve(process.cwd(), `.env.${nodeEnv}`), quiet: true });

const csv = z
  .string()
  .default('')
  .transform((value) =>
    value
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean),
  );

const envSchema = z
  .object({
    NODE_ENV: z.enum(NODE_ENVS).default('development'),
    PORT: z.coerce.number().int().min(1).max(65535).default(4000),
    API_PREFIX: z.string().startsWith('/').default('/api'),
    // Name of the deployment (e.g. dev, prod), shown by /health and in JSON logs. A label only:
    // behaviour follows NODE_ENV and the other settings. Empty = not shown.
    DEPLOY_ENV: z
      .string()
      .trim()
      .regex(/^[a-z0-9-]{1,20}$/, 'lowercase letters, digits and dashes, at most 20')
      .optional(),
    TRUST_PROXY: z.stringbool().default(false),
    CORS_ORIGINS: csv,
    LOG_LEVEL: z.enum(LOG_LEVELS).optional(),
    // text: one readable line per entry (default) | json: one JSON object per line, for log tools
    // that parse JSON (e.g. Google Cloud Logging). Text never prints raw objects.
    LOG_FORMAT: z.enum(['text', 'json']).default('text'),
    // Colors in text logs: auto = only when writing to a terminal.
    LOG_COLORS: z.enum(['auto', 'true', 'false']).default('auto'),
    // Timezone of the timestamps in text logs (IANA name). JSON logs use epoch milliseconds.
    LOG_TIMEZONE: z.string().trim().default('Asia/Kolkata'),
    FIREBASE_SERVICE_ACCOUNT_KEY: z.string().trim().optional(),
    FIREBASE_SERVICE_ACCOUNT_PATH: z.string().trim().optional(),
    FIREBASE_STORAGE_BUCKET: z.string().trim().optional(),
    // Public Firebase Web API key of the same project; only used by `npm run dev:token`.
    FIREBASE_WEB_API_KEY: z.string().trim().optional(),
    // Firebase App Check: off | monitor (log missing/invalid tokens) | enforce (reject them).
    APP_CHECK_MODE: z.enum(['off', 'monitor', 'enforce']).optional(),
    // HMAC secret for POST /api/webhook/block-slot (header x-turfbuddie-signature).
    WEBHOOK_SECRET: z.string().trim().min(16).optional(),
    // Integration tests and the DEV seed script only write to this Firebase project id.
    TEST_FIREBASE_PROJECT_ID: z.string().trim().optional(),

    // v1 partner API (HelloTick bot) keys: comma-separated `name:sha256hex` entries, made with
    // `npm run v1:new-key`. Only hashes are stored, never the keys.
    V1_API_KEYS: z
      .string()
      .default('')
      .transform((value, ctx) =>
        value
          .split(',')
          .map((entry) => entry.trim())
          .filter(Boolean)
          .map((entry) => {
            const match = /^([A-Za-z0-9._-]{1,60}):([0-9a-f]{64})$/.exec(entry);
            if (!match) {
              ctx.addIssue({
                code: 'custom',
                message: `invalid entry "${entry.slice(0, 20)}..." (expected name:sha256hex)`,
              });
              return null;
            }
            return { name: match[1], hash: match[2] };
          })
          .filter(Boolean),
      ),
    // Switch-over: also accept the outbound HELLOTICK_API_KEY on /api/v1 (logged as a warning).
    V1_ACCEPT_LEGACY_HELLOTICK_KEY: z.stringbool().default(true),

    // Payment gateway used for new payments (src/modules/payments/gateways). Only razorpay today.
    PAYMENT_PROVIDER: z.enum(['razorpay']).default('razorpay'),
    // Razorpay (payments). Test-mode keys in DEV, live keys in production.
    RAZORPAY_KEY_ID: z.string().trim().optional(),
    RAZORPAY_KEY_SECRET: z.string().trim().optional(),
    RAZORPAY_WEBHOOK_SECRET: z.string().trim().optional(),
    // How long a slot is held while it is being paid: checkout, split payments, WhatsApp bot.
    BOOKING_HOLD_MINUTES: z.coerce.number().int().min(5).max(180).default(30),
    // Pricing (same rules as the web app): platform fee = rate x one slot's price;
    // owner commission = rate x each booked slot's price.
    PLATFORM_FEE_RATE: z.coerce.number().min(0).max(1).default(0.015),
    OWNER_COMMISSION_RATE: z.coerce.number().min(0).max(1).default(0.05),
    // Coaching plans: platform fee added to the coach's price (covers Razorpay's charges).
    COACHING_PLATFORM_FEE_RATE: z.coerce.number().min(0).max(0.2).default(0.02),
    // Who sells coaching plans: 'coach' (default; the apps only show plans, the coach sells them
    // offline after a trial, so buying and renewing in the app are refused and no platform fee
    // is shown) or 'app' (customers buy and renew plans in the app, Razorpay).
    COACHING_PLAN_PURCHASE: z.enum(['coach', 'app']).default('coach'),
    // Orders API, Split 'n Pay: minutes Razorpay keeps an uncaptured (authorized) share before it
    // auto-voids it. Default BOOKING_HOLD_MINUTES + 10: a buffer for late UPI / netbanking
    // confirmations. Razorpay allows at most 7200 (5 days).
    RAZORPAY_MANUAL_CAPTURE_EXPIRY_MINUTES: z.coerce.number().int().min(12).max(7200).optional(),
    // Background job that expires unpaid orders, retries split captures and pending refunds.
    // 0 turns it off (the lazy checks on order / cart / slot reads still run).
    ORDER_SWEEP_INTERVAL_SECONDS: z.coerce.number().int().min(0).max(3600).default(60),
    // Scheduled jobs run inside the server (src/modules/jobs/scheduler.js), in minutes; 0 = off.
    // Empty = the default when NODE_ENV=production (5, 5, 5, 15), off otherwise. The npm
    // scripts (payments:jobs, turf:jobs, notifications:jobs, coaching:jobs) still run them once.
    JOBS_PAYMENTS_INTERVAL_MINUTES: z.coerce.number().int().min(0).max(1440).optional(),
    JOBS_TURF_INTERVAL_MINUTES: z.coerce.number().int().min(0).max(1440).optional(),
    JOBS_NOTIFICATIONS_INTERVAL_MINUTES: z.coerce.number().int().min(0).max(1440).optional(),
    JOBS_COACHING_INTERVAL_MINUTES: z.coerce.number().int().min(0).max(1440).optional(),
    // Group bookings (Razorpay Payment Links): also let Razorpay send its own SMS / email with
    // each member's link (on top of our WhatsApp + email). Off by default.
    RAZORPAY_PAYMENT_LINK_NOTIFY: z.stringbool().default(false),
    // How often an initiated refund whose webhook has not arrived is checked with Razorpay.
    REFUND_STATUS_CHECK_MINUTES: z.coerce.number().int().min(1).max(1440).default(30),
    // Public web app URL, used in links sent by email (split payments).
    WEB_APP_URL: z.url().optional(),
    // Email: smtp (an SMTP server) | ses (Amazon SES over HTTPS: for hosts that block SMTP ports,
    // such as AWS Lightsail) | log (write emails to the server log; DEV only, refused in production).
    EMAIL_DELIVERY: z.enum(['smtp', 'ses', 'log']).default('smtp'),
    SMTP_HOST: z.string().trim().optional(),
    SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(587),
    SMTP_USER: z.string().trim().optional(),
    SMTP_PASSWORD: z.string().optional(),
    SMTP_FROM: z.string().trim().optional(),
    // Sender address for every delivery (SES: must be verified in SES). Default SMTP_FROM, then
    // SMTP_USER.
    EMAIL_FROM: z.email().optional(),
    // EMAIL_DELIVERY=ses: SES region, and the credentials of an IAM user that may only send
    // (infra/ses-sender.yml). The AWS SDK reads AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY itself.
    SES_REGION: z.string().trim().default('ap-south-1'),
    AWS_ACCESS_KEY_ID: z.string().trim().optional(),
    AWS_SECRET_ACCESS_KEY: z.string().trim().optional(),
    // Display name and reply-to for outgoing email ("TurfBuddie <bookings@...>").
    EMAIL_FROM_NAME: z.string().trim().default('TurfBuddie'),
    EMAIL_REPLY_TO: z.email().optional(),

    // Order notifications (Orders API). Channel switches: off = that channel is skipped
    // (no error). Dry run: WHATSAPP_DELIVERY=log / EMAIL_DELIVERY=log write to the log.
    ENABLE_WHATSAPP_NOTIFICATIONS: z.stringbool().default(true),
    ENABLE_EMAIL_NOTIFICATIONS: z.stringbool().default(true),
    // Per-event switches.
    NOTIFY_SPLIT_INVITE: z.stringbool().default(true), // teammates: share + pay link
    NOTIFY_SPLIT_INVITE_ORGANIZER: z.stringbool().default(true), // organizer: split summary
    NOTIFY_BOOKING_CONFIRMED: z.stringbool().default(true),
    NOTIFY_ORDER_CLOSED: z.stringbool().default(true), // cancelled / expired
    NOTIFY_GROUP_PAYMENT_LINK: z.stringbool().default(true), // group booking: member's pay link
    NOTIFY_GROUP_REFUND: z.stringbool().default(true), // group booking: refund initiated
    // Split / group payment messages (pay links, refund notices): send = WhatsApp + email
    // (default), log = nothing is sent, each member's details and payment URL are written to
    // the log (dry runs only: teammates never get their link).
    SPLIT_PAYMENT_DELIVERY: z.enum(['send', 'log']).default('send'),
    // Approved HelloTick (WhatsApp utility) templates; empty = plain text, which WhatsApp only
    // delivers within 24 h of the recipient's last message. Variables: docs/notifications.md.
    HELLOTICK_SPLIT_INVITE_TEMPLATE: z.string().trim().optional(),
    HELLOTICK_SPLIT_ORGANIZER_TEMPLATE: z.string().trim().optional(),
    HELLOTICK_BOOKING_CONFIRMED_TEMPLATE: z.string().trim().optional(),
    HELLOTICK_BOOKING_CANCELLED_TEMPLATE: z.string().trim().optional(),
    HELLOTICK_GROUP_PAYMENT_TEMPLATE: z.string().trim().optional(),
    HELLOTICK_GROUP_REFUND_TEMPLATE: z.string().trim().optional(),
    // Email subjects; {placeholders} are filled in (see docs/notifications.md).
    EMAIL_SPLIT_INVITE_SUBJECT: z
      .string()
      .trim()
      .default('{organizerName} added you to a turf booking: pay {shareAmount}'),
    EMAIL_SPLIT_ORGANIZER_SUBJECT: z
      .string()
      .trim()
      .default('Your split booking at {turfName} is waiting for {splitCount} payments'),
    EMAIL_BOOKING_CONFIRMED_SUBJECT: z
      .string()
      .trim()
      .default('Booking confirmed: {turfName}, {date}'),
    EMAIL_ORDER_CLOSED_SUBJECT: z
      .string()
      .trim()
      .default('Booking {statusText}: {turfName}, {date}'),
    EMAIL_GROUP_PAYMENT_SUBJECT: z.string().trim().default('Complete Your Turf Booking Payment'),
    EMAIL_GROUP_REFUND_SUBJECT: z
      .string()
      .trim()
      .default('Turf Booking Cancelled - Your Refund Has Been Initiated'),

    // Push notifications (Firebase Cloud Messaging, same Firebase project as the service
    // account). fcm: send | log: write each push to the server log (DEV only, refused in
    // production). See docs/push-notifications.md.
    ENABLE_PUSH_NOTIFICATIONS: z.stringbool().default(true),
    PUSH_DELIVERY: z.enum(['fcm', 'log']).default('fcm'),
    // Android notification channel the apps create (high importance, default sound).
    PUSH_ANDROID_CHANNEL_ID: z.string().trim().min(1).default('turfbuddie_default'),
    // Devices kept per account; registering one more drops the least recently seen.
    PUSH_MAX_DEVICES_PER_USER: z.coerce.number().int().min(1).max(50).default(10),
    // Reminder pushes sent by `npm run notifications:jobs` (0 = that reminder is off).
    BOOKING_REMINDER_MINUTES: z.coerce.number().int().min(0).max(1440).default(120), // before the game
    SPLIT_PAYMENT_REMINDER_MINUTES: z.coerce.number().int().min(0).max(120).default(10), // before the hold ends
    TOURNAMENT_REMINDER_HOURS: z.coerce.number().int().min(0).max(168).default(24), // before the start
    SQUAD_REPORT_REMINDER: z.stringbool().default(true), // captain: report the outcome after the game
    // In-app notification list (GET /api/notifications): every push is also stored per account.
    ENABLE_NOTIFICATION_INBOX: z.stringbool().default(true),
    // Days a stored notification is kept (its `expireAt`, for a Firestore TTL policy); 0 = forever.
    NOTIFICATION_RETENTION_DAYS: z.coerce.number().int().min(0).max(3650).default(180),
    // Owner-side events also sent to every admin (admins collection). Empty = none.
    ADMIN_NOTIFICATION_EVENTS: csv.default([
      'offline_booking_created',
      'turf_slots_disabled',
      'turf_slots_enabled',
      'account_deletion_requested',
    ]),

    // Loyalty points for a referral (balance and history always use the same numbers).
    REFERRAL_REFERRER_POINTS: z.coerce.number().int().min(0).default(100),
    REFERRAL_REFEREE_POINTS: z.coerce.number().int().min(0).default(25),
    // Loyalty points for a player who showed up for a Fill My Squad game (0 = off).
    SQUAD_PLAY_POINTS: z.coerce.number().int().min(0).default(10),

    // WhatsApp OTP login
    // Secret used to hash OTP codes before they are stored (e.g. `openssl rand -hex 32`).
    OTP_HMAC_SECRET: z.string().trim().min(32).optional(),
    // whatsapp: send through HelloTick | log: write the code to the server log (DEV only).
    OTP_DELIVERY: z.enum(['whatsapp', 'log']).default('whatsapp'),
    HELLOTICK_API_KEY: z.string().trim().optional(),
    HELLOTICK_BASE_URL: z.url().default('https://panel.hellotick.in'),
    // Approved WhatsApp *authentication* template for the code.
    HELLOTICK_OTP_TEMPLATE_NAME: z.string().trim().optional(),
    HELLOTICK_OTP_TEMPLATE_LANG: z.string().trim().default('en'),
    // false when the template has no copy-code button.
    HELLOTICK_OTP_TEMPLATE_HAS_BUTTON: z.stringbool().default(true),

    // WhatsApp chatbot webhook (phase 6). Secret HelloTick sends in `x-webhook-secret`.
    HELLOTICK_WEBHOOK_SECRET: z.string().trim().min(16).optional(),
    // Switch-over: also accept the secret as `?secret=` in the webhook URL (as the old app did).
    HELLOTICK_WEBHOOK_ACCEPT_QUERY_SECRET: z.stringbool().default(true),
    // hellotick: send bot replies and notifications | log: write them to the server log (DEV only).
    WHATSAPP_DELIVERY: z.enum(['hellotick', 'log']).default('hellotick'),
    // Booking notifications on WhatsApp after a confirmed payment.
    HELLOTICK_SEND_CUSTOMER_CONFIRMATION: z.stringbool().default(true),
    HELLOTICK_SEND_OWNER_NOTIFICATION: z.stringbool().default(true),
    // Approved *utility* templates. When unset, plain text is sent (only delivered within 24 h
    // of the recipient's last message to us).
    HELLOTICK_BOOKING_CUSTOMER_TEMPLATE: z.string().trim().optional(),
    HELLOTICK_BOOKING_OWNER_TEMPLATE: z.string().trim().optional(),
    HELLOTICK_NOTIFICATION_TEMPLATE_LANG: z.string().trim().default('en'),
    // Coaching trials: TurfBuddie team numbers alerted on WhatsApp for every new trial
    // (comma-separated, e.g. +919876543210,9123456789). Empty = no team alerts.
    TRIAL_ALERT_WHATSAPP_NUMBERS: z.string().trim().default(''),
    // Approved templates for trial messages, "event:templateName" pairs, comma-separated.
    // Events: trial_booked_customer, trial_booked_coach, trial_booked_team, trial_proposed,
    // trial_reminder_customer, trial_reminder_coach, trial_changed_coach, trial_cancelled.
    // Events without a template are sent as plain text (delivered within 24 h only).
    HELLOTICK_TRIAL_TEMPLATES: z.string().trim().default(''),
    // Coaching plans: TurfBuddie team numbers alerted on every plan purchase. Empty = the
    // trial alert numbers.
    COACHING_ALERT_WHATSAPP_NUMBERS: z.string().trim().default(''),
    // Approved templates for plan messages, "event:templateName" pairs, comma-separated.
    // Events: plan_purchased_customer, plan_new_student_coach, plan_purchased_team,
    // plan_renewal_reminder, plan_payment_failed, plan_refunded, plan_session_cancelled,
    // plan_makeup_scheduled, plan_cancelled, plan_student_left_coach.
    HELLOTICK_PLAN_TEMPLATES: z.string().trim().default(''),
    // Turf slot bookings (Partner App slots, /api/turfs/:turfId/bookings): TurfBuddie team
    // numbers alerted on every confirmed booking. Empty = no team alerts.
    TURF_BOOKING_ALERT_WHATSAPP_NUMBERS: z.string().trim().default(''),
    // Approved templates for turf slot booking messages, "event:templateName" pairs. Events:
    // turf_booking_confirmed_customer, turf_booking_confirmed_owner, turf_booking_confirmed_team,
    // turf_booking_cancelled. Events without a template are sent as plain text (24 h only).
    HELLOTICK_TURF_BOOKING_TEMPLATES: z.string().trim().default(''),
    // Hourly grid the Partner App / admin schedule shows (start hour inclusive, end exclusive).
    TURF_SCHEDULE_START_HOUR: z.coerce.number().int().min(0).max(23).default(6),
    TURF_SCHEDULE_END_HOUR: z.coerce.number().int().min(1).max(24).default(23),
    // Turf slot bookings: how many days ahead customers can book, the customer cancellation
    // cut-off and refund (% of the amount paid), and when an unmarked booking that ended is
    // marked completed (0 = never, the owner marks it).
    TURF_BOOKING_WINDOW_DAYS: z.coerce.number().int().min(1).max(180).default(30),
    TURF_BOOKING_CANCEL_CUTOFF_HOURS: z.coerce.number().min(0).max(168).default(6),
    TURF_BOOKING_CANCEL_REFUND_PERCENT: z.coerce.number().int().min(0).max(100).default(100),
    TURF_BOOKING_AUTO_COMPLETE_HOURS: z.coerce.number().min(0).max(168).default(12),
    // Chat sessions and processed-message ids expire after this many days (Firestore TTL).
    WHATSAPP_DATA_RETENTION_DAYS: z.coerce.number().int().min(1).max(365).default(30),
  })
  .superRefine((env, ctx) => {
    if (env.TURF_SCHEDULE_END_HOUR <= env.TURF_SCHEDULE_START_HOUR) {
      ctx.addIssue({
        code: 'custom',
        path: ['TURF_SCHEDULE_END_HOUR'],
        message: 'TURF_SCHEDULE_END_HOUR must be after TURF_SCHEDULE_START_HOUR',
      });
    }
    if (
      env.RAZORPAY_MANUAL_CAPTURE_EXPIRY_MINUTES !== undefined &&
      env.RAZORPAY_MANUAL_CAPTURE_EXPIRY_MINUTES < env.BOOKING_HOLD_MINUTES + 5
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['RAZORPAY_MANUAL_CAPTURE_EXPIRY_MINUTES'],
        message: 'RAZORPAY_MANUAL_CAPTURE_EXPIRY_MINUTES must be at least BOOKING_HOLD_MINUTES + 5',
      });
    }
    if (env.FIREBASE_SERVICE_ACCOUNT_KEY && env.FIREBASE_SERVICE_ACCOUNT_PATH) {
      ctx.addIssue({
        code: 'custom',
        path: ['FIREBASE_SERVICE_ACCOUNT_PATH'],
        message:
          'Set either FIREBASE_SERVICE_ACCOUNT_KEY or FIREBASE_SERVICE_ACCOUNT_PATH, not both',
      });
    }

    if (env.NODE_ENV !== 'production') return;

    if (env.CORS_ORIGINS.length === 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['CORS_ORIGINS'],
        message: 'CORS_ORIGINS is required in production',
      });
    }
    if (!env.FIREBASE_SERVICE_ACCOUNT_KEY && !env.FIREBASE_SERVICE_ACCOUNT_PATH) {
      ctx.addIssue({
        code: 'custom',
        path: ['FIREBASE_SERVICE_ACCOUNT_KEY'],
        message:
          'FIREBASE_SERVICE_ACCOUNT_KEY or FIREBASE_SERVICE_ACCOUNT_PATH is required in production',
      });
    }
    if (!env.WEBHOOK_SECRET) {
      ctx.addIssue({
        code: 'custom',
        path: ['WEBHOOK_SECRET'],
        message: 'WEBHOOK_SECRET is required in production',
      });
    }
    if (!env.OTP_HMAC_SECRET) {
      ctx.addIssue({
        code: 'custom',
        path: ['OTP_HMAC_SECRET'],
        message: 'OTP_HMAC_SECRET is required in production',
      });
    }
    for (const key of ['RAZORPAY_KEY_ID', 'RAZORPAY_KEY_SECRET', 'RAZORPAY_WEBHOOK_SECRET']) {
      if (!env[key]) {
        ctx.addIssue({ code: 'custom', path: [key], message: `${key} is required in production` });
      }
    }
    if (!env.HELLOTICK_WEBHOOK_SECRET) {
      ctx.addIssue({
        code: 'custom',
        path: ['HELLOTICK_WEBHOOK_SECRET'],
        message: 'HELLOTICK_WEBHOOK_SECRET is required in production',
      });
    }
    if (env.WHATSAPP_DELIVERY === 'log') {
      ctx.addIssue({
        code: 'custom',
        path: ['WHATSAPP_DELIVERY'],
        message: 'WHATSAPP_DELIVERY=log is not allowed in production',
      });
    }
    if (env.EMAIL_DELIVERY === 'log') {
      ctx.addIssue({
        code: 'custom',
        path: ['EMAIL_DELIVERY'],
        message: 'EMAIL_DELIVERY=log is not allowed in production',
      });
    }
    if (env.EMAIL_DELIVERY === 'ses') {
      for (const key of ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY']) {
        if (!env[key]) {
          ctx.addIssue({
            code: 'custom',
            path: [key],
            message: `${key} is required in production with EMAIL_DELIVERY=ses`,
          });
        }
      }
      if (!env.EMAIL_FROM && !env.SMTP_FROM) {
        ctx.addIssue({
          code: 'custom',
          path: ['EMAIL_FROM'],
          message: 'EMAIL_FROM (an address verified in SES) is required with EMAIL_DELIVERY=ses',
        });
      }
    }
    if (env.PUSH_DELIVERY === 'log') {
      ctx.addIssue({
        code: 'custom',
        path: ['PUSH_DELIVERY'],
        message: 'PUSH_DELIVERY=log is not allowed in production',
      });
    }
    if (env.OTP_DELIVERY === 'log') {
      ctx.addIssue({
        code: 'custom',
        path: ['OTP_DELIVERY'],
        message: 'OTP_DELIVERY=log writes login codes to the log and is not allowed in production',
      });
    }
  });

function loadEnv() {
  // Treat empty values (`KEY=`) as "not set" so optional variables and defaults behave as expected.
  const definedVars = Object.fromEntries(
    Object.entries(process.env).filter(([, value]) => value !== undefined && value.trim() !== ''),
  );

  const result = envSchema.safeParse(definedVars);
  if (!result.success) {
    throw new Error(`Invalid environment configuration:\n${z.prettifyError(result.error)}`);
  }
  return result.data;
}

/** Validated environment variables. Prefer the `config` object over using this directly. */
export const env = loadEnv();
