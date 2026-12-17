/**
 * Reminder pushes, run every 5 minutes by `npm run notifications:jobs`:
 *
 *   split payment  split / group booking still collecting: SPLIT_PAYMENT_REMINDER_MINUTES before
 *                  the hold ends, unpaid members are asked to pay, the organizer sees who is
 *                  missing
 *   game           confirmed turf booking: BOOKING_REMINDER_MINUTES before the first slot
 *   squad report   Fill My Squad: once the game window is over, the captain is asked whether the
 *                  picked player showed up (SQUAD_REPORT_REMINDER)
 *   tournament     TOURNAMENT_REMINDER_HOURS before the start, every registered team
 *
 * (Coaching trial and plan reminders are sent by `npm run coaching:jobs`, with WhatsApp.)
 *
 * Every reminder is claimed in notificationDeliveries, so running the job again (or twice at
 * once) never pushes the same reminder twice. 0 / false switches a reminder off.
 */
import { config } from '#src/config/index.js';
import { logger } from '#src/core/logger.js';
import { inferSlotDate } from '#src/modules/bookings/booking-date.js';
import { slotStartHour } from '#src/modules/bookings/my-bookings.service.js';
import { ORDER_STATUS } from '#src/modules/orders/order.model.js';
import { ordersRepository } from '#src/modules/orders/orders.repository.js';
import { LISTING_STATUS } from '#src/modules/squad/listing.model.js';
import { squadRepository } from '#src/modules/squad/squad.repository.js';
import { squadViews } from '#src/modules/squad/squad.service.js';
import { tournamentsRepository } from '#src/modules/tournaments/tournaments.repository.js';

import { orderNotifications } from './order-notifications.js';
import { squadPush, tournamentPush } from './push-messages.js';
import { pushNotifications } from './push-notifications.js';

const MINUTE = 60_000;
const IST_OFFSET_MS = 330 * MINUTE;
/** A picked player whose game ended longer ago than this gets no report reminder. */
const SQUAD_REPORT_WINDOW_MS = 48 * 60 * MINUTE;

/** "YYYY-MM-DD" of an instant in India. */
export const istDate = (instant) =>
  new Date(instant.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);

/** When a booking's first slot starts (India time), or null when it can't be read. */
export function gameStart(order) {
  const day =
    order.bookingDate ??
    inferSlotDate(order.monthSlot, order.createdAt ?? new Date())
      ?.toISOString()
      .slice(0, 10);
  if (!day || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const hour = Math.min(...order.timeSlots.map(slotStartHour), 99);
  if (hour > 23) return null;
  return new Date(Date.parse(`${day}T00:00:00Z`) + hour * 60 * MINUTE - IST_OFFSET_MS);
}

/** Whether the reminder of something starting at `at` is due now (and it has not started). */
export const reminderDue = (at, minutesBefore, now) =>
  Boolean(at) &&
  at.getTime() > now.getTime() &&
  at.getTime() - minutesBefore * MINUTE <= now.getTime();

/** Short "today 6 PM" / "tomorrow 9 AM" / "Sat, 14 Mar" for a start time. */
export function startsWhen(at, now) {
  const day = istDate(at);
  const ist = new Date(at.getTime() + IST_OFFSET_MS);
  const h = ist.getUTCHours();
  const m = ist.getUTCMinutes();
  const clock = `${h % 12 || 12}${m ? `:${String(m).padStart(2, '0')}` : ''} ${h < 12 ? 'AM' : 'PM'}`;
  if (day === istDate(now)) return `today ${clock}`;
  if (day === istDate(new Date(now.getTime() + 24 * 60 * MINUTE))) return `tomorrow ${clock}`;
  return `on ${day}`;
}

async function bookingReminders(now, log) {
  const minutes = config.notifications.reminders.bookingMinutes;
  if (!minutes) return 0;
  const days = [...new Set([istDate(now), istDate(new Date(now.getTime() + minutes * MINUTE))])];
  let sent = 0;
  for (const order of await ordersRepository.listByBookingDates(days)) {
    if (order.status !== ORDER_STATUS.CONFIRMED) continue;
    const startsAt = gameStart(order);
    if (!reminderDue(startsAt, minutes, now)) continue;
    const results = await orderNotifications.gameReminder(order, startsAt, log);
    if (results.some((r) => r.status === 'sent')) sent += 1;
  }
  return sent;
}

async function splitPaymentReminders(now, log) {
  const minutes = config.notifications.reminders.splitPaymentMinutes;
  if (!minutes) return 0;
  let sent = 0;
  for (const order of await ordersRepository.listByStatus(ORDER_STATUS.PENDING_SPLIT)) {
    if (!reminderDue(order.holdExpiresAt, minutes, now)) continue;
    const left = Math.max(1, Math.ceil((order.holdExpiresAt.getTime() - now.getTime()) / MINUTE));
    const results = await orderNotifications.paymentReminder(order, left, log);
    if (results.some((r) => r.status === 'sent')) sent += 1;
  }
  return sent;
}

async function squadReportReminders(now, log) {
  if (!config.notifications.reminders.squadReport) return 0;
  let sent = 0;
  for (const listing of await squadRepository.listByStatus(LISTING_STATUS.PICKED)) {
    const end = listing.availableTo;
    if (listing.outcome || !listing.pickedBy || !end) continue;
    if (end > now || now.getTime() - end.getTime() > SQUAD_REPORT_WINDOW_MS) continue;
    const view = squadViews.picked(listing, now);
    const results = await pushNotifications.send(
      'squad_report_reminder',
      [{ uid: listing.pickedBy }],
      squadPush.squad_report_reminder(view),
      { once: `squad_report_${listing.id}`, ref: { listingId: listing.id }, log },
    );
    if (results.some((r) => r.status === 'sent')) sent += 1;
  }
  return sent;
}

async function tournamentReminders(now, log) {
  const hours = config.notifications.reminders.tournamentHours;
  if (!hours) return 0;
  let sent = 0;
  for (const t of await tournamentsRepository.list({ limit: 100 })) {
    if (!reminderDue(t.startDate, hours * 60, now)) continue;
    const when = startsWhen(t.startDate, now);
    for (const team of await tournamentsRepository.listAllTeams(t.id)) {
      const uid = team.raw.userUid ?? team.registeredBy ?? null;
      const results = await pushNotifications.send(
        'tournament_reminder',
        [{ uid, phone: uid ? null : team.captainPhone }],
        tournamentPush.tournament_reminder({
          tournamentName: t.name || 'Your tournament',
          tournamentId: t.id,
          teamId: team.id,
          teamName: team.teamName || 'your team',
          venue: t.venue,
          when,
        }),
        { once: `tournament_reminder_${t.id}_${team.id}`, ref: { tournamentId: t.id }, log },
      );
      if (results.some((r) => r.status === 'sent')) sent += 1;
    }
  }
  return sent;
}

export const reminderJobs = {
  /**
   * @returns {Promise<{ splitPayment: number, booking: number, squadReport: number,
   *   tournament: number, errors: number }>} reminders pushed (orders / listings / teams)
   */
  async runDue({ now = new Date(), log = logger } = {}) {
    const jobs = {
      splitPayment: splitPaymentReminders,
      booking: bookingReminders,
      squadReport: squadReportReminders,
      tournament: tournamentReminders,
    };
    const result = { errors: 0 };
    for (const [name, job] of Object.entries(jobs)) {
      try {
        result[name] = await job(now, log);
      } catch (err) {
        log.error({ err, job: name }, 'Reminder job failed');
        result[name] = 0;
        result.errors += 1;
      }
    }
    return result;
  },
};
