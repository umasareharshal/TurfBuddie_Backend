import { getDb } from '#src/infrastructure/firebase.js';

/**
 * Firestore collection names, exactly as they exist in production (including the
 * inconsistent casing). Repositories must use these constants, never string literals.
 * See docs/db-schema.md for the fields of each collection.
 */
export const COLLECTIONS = Object.freeze({
  ACCOUNT_DELETION_REQUESTS: 'accountDeletionRequests', // new: user -> admin deletion requests
  ADMINS: 'admins',
  BANNERS: 'banners',
  CARTS: 'carts',
  COACHES: 'coaches',
  COACH_ENROLLMENTS: 'coachEnrollments',
  COACH_FINANCES: 'coachFinances',
  COACH_PLAN_PAYMENTS: 'coachPlanPayments',
  COACH_PLANS: 'coachPlans',
  COACH_SESSIONS: 'coachSessions',
  COACH_TRIAL_LOCKS: 'coachTrialLocks',
  COACH_TRIALS: 'coachTrials',
  COACH_ID_DOC_ACCESS_LOGS: 'coachIdDocAccessLogs',
  COACHING_CITIES: 'coachingCities',
  COACHING_SETTINGS: 'coachingSettings',
  COACHING_SPORTS: 'coachingSports',
  // Same name the old web app read (it never existed in production); doc id = the code.
  COUPONS: 'Coupons',
  COUPON_REDEMPTIONS: 'couponRedemptions',
  LOYALTY_HISTORY: 'loyalty_history',
  LOYALTY_POINTS: 'loyalty_points',
  LEDGER_ENTRIES: 'ledgerEntries',
  NOTIFICATION_DELIVERIES: 'notificationDeliveries', // new: one per order event x recipient x channel
  // new: notificationInbox/{uid} { unreadCount }, items in its `items` subcollection (one per
  // notification sent to that account: in-app list, read / unread)
  NOTIFICATION_INBOX: 'notificationInbox',
  ORDERS: 'orders', // new: Orders API (FULL / SPLIT payments)
  OWNERS: 'owners',
  PAYMENT_EVENTS: 'paymentEvents',
  PAYMENTS: 'payments',
  PENDING_ORDERS: 'pendingOrders',
  PENDING_REGISTRATIONS: 'pendingRegistrations',
  PENDING_WHATSAPP_BOOKINGS: 'pendingWhatsAppBookings',
  PUSH_TOKENS: 'pushTokens', // new: one per device (FCM registration token), doc id = sha256(token)
  REFERRALS: 'referrals',
  SPLIT_GROUPS: 'splitGroups',
  SQUAD_LISTINGS: 'squadListings',
  SQUAD_INVITES: 'squadInvites', // new: Fill My Squad invites, doc id = {listingId}_{captainUid}
  TOURNAMENTS: 'Tournaments',
  TURFS: 'Turfs',
  TURF_BOOKINGS: 'turfBookings', // new: Partner App slot bookings, one per booking
  TURF_BOOKING_LOCKS: 'turfBookingLocks', // new: one per turf, serialises slot bookings and edits
  USERS: 'users',
  WHATSAPP_CHAT_LOGS: 'whatsappChatLogs',
  WHATSAPP_INCOMING_MESSAGES: 'whatsappIncomingMessages',
  WHATSAPP_OTPS: 'whatsappOtps',
  WHATSAPP_PROCESSED_MESSAGES: 'whatsappProcessedMessages',
  WHATSAPP_SESSIONS: 'whatsappSessions',
  WHATSAPP_WEBHOOK_ERRORS: 'whatsappWebhookErrors',
  WHATSAPP_WEBHOOK_EVENTS: 'whatsappWebhookEvents',
});

export const SUBCOLLECTIONS = Object.freeze({
  TOURNAMENT_TEAMS: 'teams',
  NOTIFICATION_ITEMS: 'items', // notificationInbox/{uid}/items/{notificationId}
});

/** @returns {import('firebase-admin/firestore').CollectionReference} */
export function collection(name) {
  return getDb().collection(name);
}
