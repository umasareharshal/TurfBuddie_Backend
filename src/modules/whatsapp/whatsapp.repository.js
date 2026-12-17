/**
 * Chatbot state in Firestore (collection names as in production):
 *   whatsappSessions/{+91XXXXXXXXXX}   where the conversation is (menu, city, turf, owner mode)
 *   whatsappProcessedMessages/{msgId}  ids already handled (HelloTick retries deliveries)
 *   whatsappChatLogs/{auto}            short audit trail: step + masked phone, no message text
 * Every document carries `expireAt` (WHATSAPP_DATA_RETENTION_DAYS) for a Firestore TTL policy.
 */
import { Timestamp } from 'firebase-admin/firestore';

import { config } from '#src/config/index.js';
import { COLLECTIONS, collection } from '#src/infrastructure/collections.js';
import { maskPhone } from '#src/modules/users/phone.js';

const expireAt = (now = new Date()) =>
  Timestamp.fromMillis(now.getTime() + config.whatsapp.retentionDays * 24 * 60 * 60 * 1000);

const sessions = () => collection(COLLECTIONS.WHATSAPP_SESSIONS);

/** Session fields the bot reads; anything else in old documents is ignored. */
const SESSION_FIELDS = [
  'waitingFor',
  'cities',
  'turfs',
  'selectedCity',
  'selectedTurf',
  'availableSlots',
  'ownerMode',
];

export const whatsappRepository = {
  async getSession(phone) {
    const snap = await sessions().doc(phone).get();
    const data = snap.exists ? snap.data() : {};
    return Object.fromEntries(
      SESSION_FIELDS.filter((k) => data[k] !== null && data[k] !== undefined).map((k) => [
        k,
        data[k],
      ]),
    );
  },

  /** Replaces the session (like the old bot's `set` without merge). */
  async saveSession(phone, session, now = new Date()) {
    await sessions()
      .doc(phone)
      .set({ ...session, updatedAt: now.getTime(), expireAt: expireAt(now) });
  },

  /**
   * Records a message id. @returns {Promise<boolean>} false when it was already processed.
   * `create` fails atomically on an existing id, so two concurrent retries cannot both pass.
   */
  async markProcessed(messageId, now = new Date()) {
    try {
      await collection(COLLECTIONS.WHATSAPP_PROCESSED_MESSAGES)
        .doc(messageId)
        .create({ processedAt: Timestamp.fromDate(now), expireAt: expireAt(now) });
      return true;
    } catch (err) {
      if (err?.code === 6 || /already exists/i.test(err?.message ?? '')) return false;
      throw err;
    }
  },

  async logStep(phone, step, now = new Date()) {
    await collection(COLLECTIONS.WHATSAPP_CHAT_LOGS).add({
      phone: maskPhone(phone),
      step,
      timestamp: now.toISOString(),
      expireAt: expireAt(now),
    });
  },
};
