/**
 * WhatsApp messages for coaching trials. Each event uses an approved template when
 * HELLOTICK_TRIAL_TEMPLATES names one (body variables {{1}}, {{2}}, ... in the order of
 * TEMPLATE_PARAMS), otherwise plain text (delivered only within 24 h of the person's last
 * message to TurfBuddie). Never throws: a failed message must not affect the trial.
 *
 * Every customer and coach message is also pushed to their phone (FCM, push-messages.js): the
 * customer is `trial.userUid`, the coach the account of `coaches/{coachId}`. The TurfBuddie
 * team alerts stay WhatsApp only.
 */
import { config } from '#src/config/index.js';
import { logger } from '#src/core/logger.js';
import { trialPush } from '#src/modules/notifications/push-messages.js';
import { pushNotifications } from '#src/modules/notifications/push-notifications.js';
import { sendWhatsAppTemplate, sendWhatsAppText } from '#src/modules/whatsapp/whatsapp-sender.js';

import { coachesRepository } from './coaches.repository.js';
import { formatIst } from './trial-time.js';

const rupees = (n) => `₹${Number(n || 0).toLocaleString('en-IN')}`;

/** Where the trial happens, for messages. */
export function placeOf(trial) {
  if (trial.mode === 'home') {
    return `@Home${trial.homeArea ? `, ${trial.homeArea}` : ''}${trial.homeAddress ? ` (${trial.homeAddress})` : ''}`;
  }
  const v = trial.venue ?? {};
  return [v.name, v.address].filter(Boolean).join(', ') || 'the venue';
}

const student = (t) => `${t.studentName} (${t.studentAge}, ${t.skillLevel})`;

/** Template body variables per event, in order. Keep in sync with the templates in HelloTick. */
export const TEMPLATE_PARAMS = {
  trial_booked_customer: (t) => [t.customerName, t.coachName, formatIst(t.start), placeOf(t)],
  trial_booked_coach: (t) => [
    t.coachName,
    student(t),
    formatIst(t.start),
    placeOf(t),
    t.customerPhone ?? '-',
  ],
  trial_booked_team: (t) => [
    t.coachName,
    student(t),
    formatIst(t.start),
    placeOf(t),
    t.customerName,
    t.customerPhone ?? '-',
  ],
  trial_proposed: (t) => [
    t.customerName,
    t.coachName,
    formatIst(t.proposedStart),
    t.proposalReason ?? '-',
  ],
  trial_reminder_customer: (t) => [t.customerName, t.coachName, formatIst(t.start), placeOf(t)],
  trial_reminder_coach: (t) => [t.coachName, student(t), formatIst(t.start), placeOf(t)],
  trial_changed_coach: (t, what) => [t.coachName, t.studentName, what],
  trial_cancelled: (t, refund) => [t.customerName, t.coachName, formatIst(t.start), refund],
  trial_completed_customer: (t) => [t.customerName, t.coachName],
  trial_outcome_reminder_coach: (t) => [t.coachName, t.studentName, formatIst(t.start)],
};

export const trialMessages = {
  trial_booked_customer: (t) =>
    `Hi ${t.customerName}, your trial with Coach *${t.coachName}* is booked! 🎉\n\n` +
    `📅 ${formatIst(t.start)} (${t.durationMinutes} min)\n📍 ${placeOf(t)}\n👤 ${student(t)}\n` +
    (t.price ? `💰 Paid: ${rupees(t.price)}\n` : '') +
    `\nYou can reschedule or cancel in the app. - Turf Buddie`,

  trial_booked_coach: (t) =>
    `New trial booked, Coach ${t.coachName}! 🏏\n\n` +
    `👤 ${student(t)}\n📅 ${formatIst(t.start)} (${t.durationMinutes} min)\n📍 ${placeOf(t)}\n` +
    `📞 Customer: ${t.customerName}, ${t.customerPhone ?? '-'}\n\n` +
    `To change the time, open your coach dashboard. - Turf Buddie`,

  trial_booked_team: (t) =>
    `New coaching trial: ${t.coachName}\n👤 ${student(t)}\n📅 ${formatIst(t.start)}\n📍 ${placeOf(t)}\n` +
    `📞 ${t.customerName}, ${t.customerPhone ?? '-'}` +
    (t.price ? `\n💰 ${rupees(t.price)}` : '\n💰 Free trial'),

  trial_proposed: (t) =>
    `Hi ${t.customerName}, Coach *${t.coachName}* can't make your trial at the booked time` +
    (t.proposalReason ? ` (${t.proposalReason})` : '') +
    ` and proposed:\n\n📅 ${formatIst(t.proposedStart)}\n\n` +
    `Please open the TurfBuddie app to accept the new time or cancel. - Turf Buddie`,

  trial_reminder_customer: (t) =>
    `Reminder: your trial with Coach *${t.coachName}* is at ${formatIst(t.start)}.\n📍 ${placeOf(t)}\n\nSee you there! - Turf Buddie`,

  trial_reminder_coach: (t) =>
    `Reminder, Coach ${t.coachName}: trial with ${student(t)} at ${formatIst(t.start)}.\n📍 ${placeOf(t)}\n📞 ${t.customerPhone ?? '-'}`,

  trial_changed_coach: (t, what) =>
    `Coach ${t.coachName}, trial update for ${t.studentName}: ${what}. - Turf Buddie`,

  trial_cancelled: (t, refund) =>
    `Hi ${t.customerName}, your trial with Coach *${t.coachName}* on ${formatIst(t.start)} is cancelled.` +
    (refund ? `\n\n${refund}` : '') +
    ' - Turf Buddie',

  trial_completed_customer: (t) =>
    `Hi ${t.customerName}, thanks for your trial with Coach *${t.coachName}*! 🙌\n\n` +
    `Liked it? See the coach's plans in the TurfBuddie app. Coach ${t.coachName} will contact you to join. - Turf Buddie`,

  trial_outcome_reminder_coach: (t) =>
    `Coach ${t.coachName}, how did the trial with ${t.studentName} (${formatIst(t.start)}) go? ` +
    `Please mark it completed or no-show in your coach app. - Turf Buddie`,
};

async function send(event, phone, trial, extra, log) {
  if (!phone) return 'skipped';
  try {
    const template = config.whatsapp.trialTemplates[event];
    const result = template
      ? await sendWhatsAppTemplate(phone, template, TEMPLATE_PARAMS[event](trial, extra), {
          log,
          event,
        })
      : await sendWhatsAppText(phone, trialMessages[event](trial, extra), { log, event });
    return result.ok ? 'sent' : 'failed';
  } catch (err) {
    log.warn({ err, event }, 'Trial WhatsApp message failed');
    return 'failed';
  }
}

/** The coach's login account, for pushes (the coach document id is not the uid). */
async function coachAccount(coachId) {
  if (!coachId) return null;
  const coach = await coachesRepository.findById(coachId).catch(() => null);
  return coach?.uid ? { uid: coach.uid, role: 'coach' } : null;
}

/** Push to the customer ('customer') or the coach ('coach'). Never throws. */
async function push(event, who, trial, extra, log) {
  const recipient =
    who === 'coach' ? await coachAccount(trial.coachId) : { uid: trial.userUid ?? null };
  return pushNotifications.send(event, [recipient], trialPush[event](trial, extra), {
    ref: { trialId: trial.id },
    log,
  });
}

export const trialNotifications = {
  /** Trial confirmed: customer, coach and the TurfBuddie team numbers. */
  async booked(trial, log = logger) {
    const pushed = Promise.all([
      push('trial_booked_customer', 'customer', trial, null, log),
      push('trial_booked_coach', 'coach', trial, null, log),
    ]);
    const result = {
      customer: await send('trial_booked_customer', trial.customerPhone, trial, null, log),
      coach: await send('trial_booked_coach', trial.coachPhone, trial, null, log),
      team: [],
    };
    for (const number of config.whatsapp.trialAlertNumbers) {
      result.team.push(await send('trial_booked_team', number, trial, null, log));
    }
    log.info({ trialId: trial.id, ...result }, 'Trial booked notifications');
    await pushed;
    return result;
  },

  async proposed(trial, log = logger) {
    const [status] = await Promise.all([
      send('trial_proposed', trial.customerPhone, trial, null, log),
      push('trial_proposed', 'customer', trial, null, log),
    ]);
    return status;
  },

  /**
   * The customer accepted the coach's new time: confirms it to the customer, with the same
   * message as a new booking (the trial is booked at the new time; no extra template needed).
   */
  async rescheduleConfirmed(trial, log = logger) {
    const [status] = await Promise.all([
      send('trial_booked_customer', trial.customerPhone, trial, null, log),
      push('trial_booked_customer', 'customer', trial, null, log),
    ]);
    return status;
  },

  /** The customer rescheduled, cancelled or accepted a new time: tell the coach. */
  async changedForCoach(trial, what, log = logger) {
    const [status] = await Promise.all([
      send('trial_changed_coach', trial.coachPhone, trial, what, log),
      push('trial_changed_coach', 'coach', trial, what, log),
    ]);
    return status;
  },

  async cancelled(trial, refundText, log = logger) {
    const [status] = await Promise.all([
      send('trial_cancelled', trial.customerPhone, trial, refundText, log),
      push('trial_cancelled', 'customer', trial, refundText, log),
    ]);
    return status;
  },

  /** Trial completed (by the coach or the system): the customer is told to see the coach's plans. */
  async completed(trial, log = logger) {
    const [status] = await Promise.all([
      send('trial_completed_customer', trial.customerPhone, trial, null, log),
      push('trial_completed_customer', 'customer', trial, null, log),
    ]);
    return status;
  },

  /** The trial ended but the coach hasn't marked it completed or no-show. */
  async outcomeReminder(trial, log = logger) {
    const [status] = await Promise.all([
      send('trial_outcome_reminder_coach', trial.coachPhone, trial, null, log),
      push('trial_outcome_reminder_coach', 'coach', trial, null, log),
    ]);
    return status;
  },

  async reminders(trial, log = logger) {
    const pushed = Promise.all([
      push('trial_reminder_customer', 'customer', trial, null, log),
      push('trial_reminder_coach', 'coach', trial, null, log),
    ]);
    const result = {
      customer: await send('trial_reminder_customer', trial.customerPhone, trial, null, log),
      coach: await send('trial_reminder_coach', trial.coachPhone, trial, null, log),
    };
    await pushed;
    return result;
  },
};
