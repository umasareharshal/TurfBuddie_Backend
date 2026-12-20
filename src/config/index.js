import { env } from './env.js';

const defaultLogLevel = {
  development: 'debug',
  production: 'info',
  test: 'silent',
};

/**
 * Validated, read-only application configuration.
 * Import this everywhere instead of reading `process.env` directly.
 */
/** "a, b,,c" -> ['a', 'b', 'c'] */
const numberList = (value) =>
  Object.freeze(
    value
      .split(',')
      .map((n) => n.trim())
      .filter(Boolean),
  );

/** "event:template,event2:template2" -> { event: 'template', event2: 'template2' } */
const templateMap = (value) =>
  Object.freeze(
    Object.fromEntries(
      value
        .split(',')
        .map((pair) => pair.split(':').map((s) => s.trim()))
        .filter(([event, name]) => event && name),
    ),
  );

export const config = Object.freeze({
  env: env.NODE_ENV,
  isDevelopment: env.NODE_ENV === 'development',
  isProduction: env.NODE_ENV === 'production',
  isTest: env.NODE_ENV === 'test',
  /** Deployment label (DEPLOY_ENV, e.g. 'dev' / 'prod'), or null. Never drives behaviour. */
  deployEnv: env.DEPLOY_ENV ?? null,

  server: Object.freeze({
    port: env.PORT,
    apiPrefix: env.API_PREFIX,
    trustProxy: env.TRUST_PROXY,
  }),

  cors: Object.freeze({
    origins: env.CORS_ORIGINS,
  }),

  log: Object.freeze({
    level: env.LOG_LEVEL ?? defaultLogLevel[env.NODE_ENV],
    format: env.LOG_FORMAT,
    colors: env.LOG_COLORS,
    timeZone: env.LOG_TIMEZONE,
  }),

  firebase: Object.freeze({
    serviceAccountKey: env.FIREBASE_SERVICE_ACCOUNT_KEY,
    serviceAccountPath: env.FIREBASE_SERVICE_ACCOUNT_PATH,
    storageBucket: env.FIREBASE_STORAGE_BUCKET,
    webApiKey: env.FIREBASE_WEB_API_KEY,
  }),

  auth: Object.freeze({
    /** Monitor first: log requests without a valid App Check token until both apps send one. */
    appCheckMode: env.APP_CHECK_MODE ?? (env.NODE_ENV === 'test' ? 'off' : 'monitor'),
  }),

  webhooks: Object.freeze({
    secret: env.WEBHOOK_SECRET,
  }),

  v1: Object.freeze({
    apiKeys: Object.freeze(env.V1_API_KEYS),
    acceptLegacyHellotickKey: env.V1_ACCEPT_LEGACY_HELLOTICK_KEY,
    timeZone: 'Asia/Kolkata', // "today" for the WhatsApp bot is the date in India
    bookingHoldMinutes: env.BOOKING_HOLD_MINUTES, // unpaid bot bookings free the slot after this
  }),

  payments: Object.freeze({
    provider: env.PAYMENT_PROVIDER,
    razorpay: Object.freeze({
      keyId: env.RAZORPAY_KEY_ID,
      keySecret: env.RAZORPAY_KEY_SECRET,
      webhookSecret: env.RAZORPAY_WEBHOOK_SECRET,
    }),
    currency: 'INR',
    holdMinutes: env.BOOKING_HOLD_MINUTES,
    platformFeeRate: env.PLATFORM_FEE_RATE,
    ownerCommissionRate: env.OWNER_COMMISSION_RATE,
    coachingPlatformFeeRate: env.COACHING_PLATFORM_FEE_RATE,
    /** 'coach': plans are sold by the coach offline (apps only show them); 'app': bought in the app. */
    coachingPlanPurchase: env.COACHING_PLAN_PURCHASE,
    loyaltyPointsPerRupee: 2, // 2 points = ₹1 discount (web app rule)
    // Split 'n Pay orders: Razorpay auto-voids an uncaptured share after this many minutes.
    manualCaptureExpiryMinutes: Math.max(
      12,
      env.RAZORPAY_MANUAL_CAPTURE_EXPIRY_MINUTES ?? env.BOOKING_HOLD_MINUTES + 10,
    ),
    orderSweepIntervalSeconds: env.ORDER_SWEEP_INTERVAL_SECONDS,
    paymentLinkNotify: env.RAZORPAY_PAYMENT_LINK_NOTIFY,
    refundStatusCheckMinutes: env.REFUND_STATUS_CHECK_MINUTES,
  }),

  /** Scheduled jobs run by the server, in minutes (0 = off). See src/modules/jobs/scheduler.js. */
  jobs: Object.freeze({
    paymentsIntervalMinutes:
      env.JOBS_PAYMENTS_INTERVAL_MINUTES ?? (env.NODE_ENV === 'production' ? 5 : 0),
    turfIntervalMinutes: env.JOBS_TURF_INTERVAL_MINUTES ?? (env.NODE_ENV === 'production' ? 5 : 0),
    notificationsIntervalMinutes:
      env.JOBS_NOTIFICATIONS_INTERVAL_MINUTES ?? (env.NODE_ENV === 'production' ? 5 : 0),
    coachingIntervalMinutes:
      env.JOBS_COACHING_INTERVAL_MINUTES ?? (env.NODE_ENV === 'production' ? 15 : 0),
  }),

  /** Turf slot bookings (Partner App slots). */
  turfBookings: Object.freeze({
    windowDays: env.TURF_BOOKING_WINDOW_DAYS,
    cancelCutoffHours: env.TURF_BOOKING_CANCEL_CUTOFF_HOURS,
    cancelRefundPercent: env.TURF_BOOKING_CANCEL_REFUND_PERCENT,
    autoCompleteHours: env.TURF_BOOKING_AUTO_COMPLETE_HOURS,
  }),

  turfOps: Object.freeze({
    scheduleStartHour: env.TURF_SCHEDULE_START_HOUR,
    scheduleEndHour: env.TURF_SCHEDULE_END_HOUR,
  }),

  webApp: Object.freeze({
    url: env.WEB_APP_URL,
  }),

  email: Object.freeze({
    delivery: env.EMAIL_DELIVERY,
    smtp: Object.freeze({
      host: env.SMTP_HOST,
      port: env.SMTP_PORT,
      user: env.SMTP_USER,
      password: env.SMTP_PASSWORD,
    }),
    /** Sender address, whatever the delivery. */
    from: env.EMAIL_FROM ?? env.SMTP_FROM ?? env.SMTP_USER,
    ses: Object.freeze({ region: env.SES_REGION }),
    fromName: env.EMAIL_FROM_NAME,
    replyTo: env.EMAIL_REPLY_TO,
  }),

  /** Order notifications: channel switches, per-event switches, templates and subjects. */
  notifications: Object.freeze({
    whatsapp: Object.freeze({
      enabled: env.ENABLE_WHATSAPP_NOTIFICATIONS,
      templates: Object.freeze({
        splitInvite: env.HELLOTICK_SPLIT_INVITE_TEMPLATE,
        splitOrganizer: env.HELLOTICK_SPLIT_ORGANIZER_TEMPLATE,
        bookingConfirmed:
          env.HELLOTICK_BOOKING_CONFIRMED_TEMPLATE ?? env.HELLOTICK_BOOKING_CUSTOMER_TEMPLATE,
        orderClosed: env.HELLOTICK_BOOKING_CANCELLED_TEMPLATE,
        groupPayment: env.HELLOTICK_GROUP_PAYMENT_TEMPLATE,
        groupRefund: env.HELLOTICK_GROUP_REFUND_TEMPLATE,
      }),
    }),
    email: Object.freeze({
      enabled: env.ENABLE_EMAIL_NOTIFICATIONS,
      subjects: Object.freeze({
        splitInvite: env.EMAIL_SPLIT_INVITE_SUBJECT,
        splitOrganizer: env.EMAIL_SPLIT_ORGANIZER_SUBJECT,
        bookingConfirmed: env.EMAIL_BOOKING_CONFIRMED_SUBJECT,
        orderClosed: env.EMAIL_ORDER_CLOSED_SUBJECT,
        groupPayment: env.EMAIL_GROUP_PAYMENT_SUBJECT,
        groupRefund: env.EMAIL_GROUP_REFUND_SUBJECT,
      }),
    }),
    events: Object.freeze({
      splitInvite: env.NOTIFY_SPLIT_INVITE,
      splitInviteOrganizer: env.NOTIFY_SPLIT_INVITE_ORGANIZER,
      bookingConfirmed: env.NOTIFY_BOOKING_CONFIRMED,
      orderClosed: env.NOTIFY_ORDER_CLOSED,
      groupPaymentLink: env.NOTIFY_GROUP_PAYMENT_LINK,
      groupRefund: env.NOTIFY_GROUP_REFUND,
    }),
    /** 'log': split / group payment messages are only logged (SPLIT_PAYMENT_DELIVERY). */
    splitPaymentDelivery: env.SPLIT_PAYMENT_DELIVERY,
    /** Push notifications (FCM), every feature. See docs/push-notifications.md. */
    push: Object.freeze({
      enabled: env.ENABLE_PUSH_NOTIFICATIONS,
      delivery: env.PUSH_DELIVERY,
      androidChannelId: env.PUSH_ANDROID_CHANNEL_ID,
      maxDevicesPerUser: env.PUSH_MAX_DEVICES_PER_USER,
    }),
    /** In-app notification list (notificationInbox). See docs/push-notifications.md. */
    inbox: Object.freeze({
      enabled: env.ENABLE_NOTIFICATION_INBOX,
      retentionDays: env.NOTIFICATION_RETENTION_DAYS,
    }),
    /** Owner-side events also pushed to admins. */
    adminEvents: Object.freeze([...env.ADMIN_NOTIFICATION_EVENTS]),
    /** Reminder pushes (`npm run notifications:jobs`); 0 / false = off. */
    reminders: Object.freeze({
      bookingMinutes: env.BOOKING_REMINDER_MINUTES,
      splitPaymentMinutes: env.SPLIT_PAYMENT_REMINDER_MINUTES,
      tournamentHours: env.TOURNAMENT_REMINDER_HOURS,
      squadReport: env.SQUAD_REPORT_REMINDER,
    }),
  }),

  loyalty: Object.freeze({
    pointsPerBookedSlot: 25,
    referrerPoints: env.REFERRAL_REFERRER_POINTS,
    refereePoints: env.REFERRAL_REFEREE_POINTS,
    pointsPerSquadPlay: env.SQUAD_PLAY_POINTS,
  }),

  otp: Object.freeze({
    hmacSecret: env.OTP_HMAC_SECRET,
    delivery: env.OTP_DELIVERY,
  }),

  hellotick: Object.freeze({
    apiKey: env.HELLOTICK_API_KEY,
    baseUrl: env.HELLOTICK_BASE_URL,
    otpTemplate: Object.freeze({
      name: env.HELLOTICK_OTP_TEMPLATE_NAME,
      language: env.HELLOTICK_OTP_TEMPLATE_LANG,
      hasButton: env.HELLOTICK_OTP_TEMPLATE_HAS_BUTTON,
    }),
    webhookSecret: env.HELLOTICK_WEBHOOK_SECRET,
    acceptQuerySecret: env.HELLOTICK_WEBHOOK_ACCEPT_QUERY_SECRET,
  }),

  whatsapp: Object.freeze({
    delivery: env.WHATSAPP_DELIVERY,
    trialAlertNumbers: numberList(env.TRIAL_ALERT_WHATSAPP_NUMBERS),
    trialTemplates: templateMap(env.HELLOTICK_TRIAL_TEMPLATES),
    coachingAlertNumbers: numberList(
      env.COACHING_ALERT_WHATSAPP_NUMBERS || env.TRIAL_ALERT_WHATSAPP_NUMBERS,
    ),
    planTemplates: templateMap(env.HELLOTICK_PLAN_TEMPLATES),
    turfBookingAlertNumbers: numberList(env.TURF_BOOKING_ALERT_WHATSAPP_NUMBERS),
    turfBookingTemplates: templateMap(env.HELLOTICK_TURF_BOOKING_TEMPLATES),
    retentionDays: env.WHATSAPP_DATA_RETENTION_DAYS,
    notifications: Object.freeze({
      customer: env.HELLOTICK_SEND_CUSTOMER_CONFIRMATION,
      owner: env.HELLOTICK_SEND_OWNER_NOTIFICATION,
      customerTemplate: env.HELLOTICK_BOOKING_CUSTOMER_TEMPLATE,
      ownerTemplate: env.HELLOTICK_BOOKING_OWNER_TEMPLATE,
      templateLanguage: env.HELLOTICK_NOTIFICATION_TEMPLATE_LANG,
    }),
  }),

  test: Object.freeze({
    firebaseProjectId: env.TEST_FIREBASE_PROJECT_ID,
  }),
});
