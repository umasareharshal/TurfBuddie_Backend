/**
 * WhatsApp messages for coaching plans. Each event uses an approved template when
 * HELLOTICK_PLAN_TEMPLATES names one (body variables {{1}}, {{2}}, ... in the order of
 * TEMPLATE_PARAMS), otherwise plain text (delivered only within 24 h of the person's last
 * message to TurfBuddie). Never throws: a failed message must not affect a payment.
 *
 * Every customer and coach message is also pushed to their phone (FCM, push-messages.js): the
 * customer is `enrollment.userUid`, the coach the account of `coaches/{coachId}`. The
 * TurfBuddie team alerts stay WhatsApp only.
 */
import { config } from '#src/config/index.js';
import { logger } from '#src/core/logger.js';
import { planPush } from '#src/modules/notifications/push-messages.js';
import { pushNotifications } from '#src/modules/notifications/push-notifications.js';
import { sendWhatsAppTemplate, sendWhatsAppText } from '#src/modules/whatsapp/whatsapp-sender.js';

import { coachesRepository } from './coaches.repository.js';
import { toMinutes } from './trial-time.js';

const rupees = (n) =>
  `₹${Number(n || 0).toLocaleString('en-IN', { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;

const DAY_NAMES = {
  mon: 'Mon',
  tue: 'Tue',
  wed: 'Wed',
  thu: 'Thu',
  fri: 'Fri',
  sat: 'Sat',
  sun: 'Sun',
};

const clock = (hhmm) => {
  const m = toMinutes(hhmm);
  const h = Math.floor(m / 60);
  return `${h % 12 || 12}:${String(m % 60).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
};

/** "Mon, Wed, Fri 6:00 AM" or "Mon 6:00 AM, Thu 7:30 PM" */
export function scheduleText(schedule) {
  const times = new Set(schedule.map((s) => s.start));
  if (times.size === 1) {
    return `${schedule.map((s) => DAY_NAMES[s.day]).join(', ')} ${clock(schedule[0].start)}`;
  }
  return schedule.map((s) => `${DAY_NAMES[s.day]} ${clock(s.start)}`).join(', ');
}

/** "5 Dec 2026" */
export const dateText = (isoDate) =>
  isoDate
    ? new Intl.DateTimeFormat('en-IN', {
        day: 'numeric',
        month: 'short',
        year: 'numeric',
        timeZone: 'UTC',
      }).format(new Date(`${isoDate}T00:00:00Z`))
    : '-';

export function placeOfEnrollment(e) {
  if (e.mode === 'home') return `@Home${e.homeArea ? `, ${e.homeArea}` : ''}`;
  const v = e.venue ?? {};
  return [v.name, v.address].filter(Boolean).join(', ') || 'the venue';
}

const months = (n) => `${n} month${n > 1 ? 's' : ''}`;
const student = (e) => `${e.studentName} (${e.studentAge}, ${e.skillLevel})`;

/** Template body variables per event, in order. Keep in sync with the templates in HelloTick. */
export const TEMPLATE_PARAMS = {
  plan_purchased_customer: (e, p) => [
    e.customerName,
    e.planName,
    e.coachName,
    `${dateText(p.periodStart)} to ${dateText(p.periodEnd)}`,
    rupees(p.total),
  ],
  plan_new_student_coach: (e) => [
    e.coachName,
    student(e),
    e.planName,
    scheduleText(e.schedule),
    dateText(e.startDate),
    e.customerPhone ?? '-',
  ],
  plan_purchased_team: (e, p) => [
    e.coachName,
    e.planName,
    student(e),
    `${p.kind}, ${months(p.months)}`,
    rupees(p.total),
    e.customerPhone ?? '-',
  ],
  plan_renewal_reminder: (e) => [e.customerName, e.planName, e.coachName, dateText(e.endDate)],
  plan_payment_failed: (e, p) => [e.customerName, e.planName, rupees(p.total)],
  plan_refunded: (e, p) => [e.customerName, e.planName, rupees(p.refundAmount ?? p.total)],
  plan_session_cancelled: (e, x) => [e.customerName, e.coachName, x.when, x.reason ?? '-'],
  plan_makeup_scheduled: (e, x) => [e.customerName, e.coachName, x.when, placeOfEnrollment(e)],
  plan_cancelled: (e, x) => [e.customerName, e.planName, x.refundText],
  plan_student_left_coach: (e) => [e.coachName, e.studentName, e.planName],
};

export const planMessages = {
  plan_purchased_customer: (e, p) =>
    `Hi ${e.customerName}, payment received! ✅\n\n` +
    `🏅 ${e.planName} with Coach *${e.coachName}*\n` +
    `👤 ${student(e)}\n🗓️ ${scheduleText(e.schedule)} (${e.sessionMinutes} min)\n📍 ${placeOfEnrollment(e)}\n` +
    `📆 ${dateText(p.periodStart)} to ${dateText(p.periodEnd)} (${months(p.months)})\n\n` +
    `Receipt\nPlan: ${rupees(p.planPrice)}\nPlatform fee: ${rupees(p.platformFee)}\n*Total paid: ${rupees(p.total)}*\n` +
    `Payment id: ${p.razorpayPaymentId ?? '-'}\n\n- Turf Buddie`,

  plan_new_student_coach: (e) =>
    `New student, Coach ${e.coachName}! 🎉\n\n` +
    `👤 ${student(e)}\n🏅 ${e.planName}\n🗓️ ${scheduleText(e.schedule)} (${e.sessionMinutes} min)\n` +
    `📍 ${placeOfEnrollment(e)}${e.homeAddress ? ` (${e.homeAddress})` : ''}\n📆 Starts ${dateText(e.startDate)}\n` +
    `📞 ${e.customerName}, ${e.customerPhone ?? '-'}\n\n- Turf Buddie`,

  plan_purchased_team: (e, p) =>
    `Coaching plan ${p.kind === 'renewal' ? 'renewed' : 'purchased'}: ${e.coachName}\n` +
    `🏅 ${e.planName} (${months(p.months)})\n👤 ${student(e)}\n` +
    `💰 ${rupees(p.total)} (coach ${rupees(p.coachShare)}, commission ${rupees(p.commission)}, fee ${rupees(p.platformFee)})\n` +
    `📞 ${e.customerName}, ${e.customerPhone ?? '-'}`,

  plan_renewal_reminder: (e) =>
    `Hi ${e.customerName}, your plan *${e.planName}* with Coach ${e.coachName} ends on ${dateText(e.endDate)}.\n\n` +
    `Renew in the TurfBuddie app to keep your place. - Turf Buddie`,

  plan_payment_failed: (e, p) =>
    `Hi ${e.customerName}, your payment of ${rupees(p.total)} for *${e.planName}* did not go through.\n\n` +
    `No money was taken. Please try again in the TurfBuddie app. - Turf Buddie`,

  plan_refunded: (e, p) =>
    `Hi ${e.customerName}, we could not complete *${e.planName}*` +
    ` (${p.refundReason ?? 'the place was no longer available'}).\n\n` +
    `Your payment of ${rupees(p.refundAmount ?? p.total)} is being refunded (5-7 business days). - Turf Buddie`,
};

const PLAN_EXTRA_MESSAGES = {
  plan_session_cancelled: (e, x) =>
    `Hi ${e.customerName}, Coach *${e.coachName}* can't take the session on ${x.when}` +
    (x.reason ? ` (${x.reason})` : '') +
    `.

You'll get an extra session later; we'll message you the new time. - Turf Buddie`,
  plan_makeup_scheduled: (e, x) =>
    `Hi ${e.customerName}, your extra session with Coach *${e.coachName}* is on ${x.when}.
📍 ${placeOfEnrollment(e)}

- Turf Buddie`,
  plan_cancelled: (e, x) =>
    `Hi ${e.customerName}, your plan *${e.planName}* with Coach ${e.coachName} is cancelled.

${x.refundText} - Turf Buddie`,
  plan_student_left_coach: (e) =>
    `Coach ${e.coachName}, ${e.studentName} has left *${e.planName}* (plan cancelled). - Turf Buddie`,
};
Object.assign(planMessages, PLAN_EXTRA_MESSAGES);

/** Push to the customer ('customer') or the coach ('coach'). Never throws. */
async function push(event, who, enrollment, extra, log) {
  let recipient = { uid: enrollment.userUid ?? null };
  if (who === 'coach') {
    const coach = enrollment.coachId
      ? await coachesRepository.findById(enrollment.coachId).catch(() => null)
      : null;
    recipient = coach?.uid ? { uid: coach.uid, role: 'coach' } : null;
  }
  return pushNotifications.send(event, [recipient], planPush[event](enrollment, extra), {
    ref: { enrollmentId: enrollment.id },
    log,
  });
}

/** WhatsApp and push of one event to one person; returns the WhatsApp status. */
async function both(event, who, phone, enrollment, extra, log) {
  const [status] = await Promise.all([
    send(event, phone, enrollment, extra, log),
    push(event, who, enrollment, extra, log),
  ]);
  return status;
}

async function send(event, phone, enrollment, payment, log) {
  if (!phone) return 'skipped';
  try {
    const template = config.whatsapp.planTemplates[event];
    const result = template
      ? await sendWhatsAppTemplate(phone, template, TEMPLATE_PARAMS[event](enrollment, payment), {
          log,
          event,
        })
      : await sendWhatsAppText(phone, planMessages[event](enrollment, payment), { log, event });
    return result.ok ? 'sent' : 'failed';
  } catch (err) {
    log.warn({ err, event }, 'Plan WhatsApp message failed');
    return 'failed';
  }
}

export const planNotifications = {
  /** Payment captured: receipt to the customer, the coach (new students) and the team. */
  async purchased(enrollment, payment, log = logger) {
    const result = {
      customer: await both(
        'plan_purchased_customer',
        'customer',
        enrollment.customerPhone,
        enrollment,
        payment,
        log,
      ),
      coach:
        payment.kind === 'new'
          ? await both(
              'plan_new_student_coach',
              'coach',
              enrollment.coachPhone,
              enrollment,
              payment,
              log,
            )
          : 'skipped',
      team: [],
    };
    for (const number of config.whatsapp.coachingAlertNumbers) {
      result.team.push(await send('plan_purchased_team', number, enrollment, payment, log));
    }
    log.info(
      { enrollmentId: enrollment.id, paymentId: payment.id, ...result },
      'Plan purchase notifications',
    );
    return result;
  },

  renewalReminder: (enrollment, log = logger) =>
    both('plan_renewal_reminder', 'customer', enrollment.customerPhone, enrollment, null, log),

  paymentFailed: (enrollment, payment, log = logger) =>
    both('plan_payment_failed', 'customer', enrollment.customerPhone, enrollment, payment, log),

  refunded: (enrollment, payment, log = logger) =>
    both('plan_refunded', 'customer', enrollment.customerPhone, enrollment, payment, log),

  /** The coach missed a session or is on leave: { when, reason }. */
  sessionCancelled: (enrollment, extra, log = logger) =>
    both('plan_session_cancelled', 'customer', enrollment.customerPhone, enrollment, extra, log),

  makeupScheduled: (enrollment, extra, log = logger) =>
    both('plan_makeup_scheduled', 'customer', enrollment.customerPhone, enrollment, extra, log),

  /** Plan cancelled: the customer (with the refund) and the coach. */
  async cancelled(enrollment, refundText, log = logger) {
    return {
      customer: await both(
        'plan_cancelled',
        'customer',
        enrollment.customerPhone,
        enrollment,
        { refundText },
        log,
      ),
      coach: await both(
        'plan_student_left_coach',
        'coach',
        enrollment.coachPhone,
        enrollment,
        null,
        log,
      ),
    };
  },
};
