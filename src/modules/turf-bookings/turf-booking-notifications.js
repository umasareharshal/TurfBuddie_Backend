/**
 * WhatsApp (HelloTick) messages for turf slot bookings. Each event uses an approved template
 * when HELLOTICK_TURF_BOOKING_TEMPLATES names one (body variables {{1}}, {{2}}, ... in the order
 * of TEMPLATE_PARAMS), otherwise plain text (delivered only within 24 h of the person's last
 * message to TurfBuddie). The sender reports what happened (sent / failed / skipped); nothing
 * here claims a message went out when HelloTick is not configured. Never throws: a failed
 * message must not affect the booking.
 *
 * Recipients: the customer, the turf owner (owners/{ownerId} mobile or phone) and the
 * TurfBuddie team numbers (TURF_BOOKING_ALERT_WHATSAPP_NUMBERS).
 */
import { config } from '#src/config/index.js';
import { logger } from '#src/core/logger.js';
import { formatIst } from '#src/modules/coaching/trial-time.js';
import { roleNotifications } from '#src/modules/notifications/role-notifications.js';
import { ownersRepository } from '#src/modules/owners/owners.repository.js';
import { sendWhatsAppTemplate, sendWhatsAppText } from '#src/modules/whatsapp/whatsapp-sender.js';

const rupees = (n) => `₹${Number(n || 0).toLocaleString('en-IN')}`;
const when = (b) => `${formatIst(b.start)} (${b.durationMinutes} min)`;
const place = (b) => `${b.turfName}, ${b.court}`;
const paidText = (b) => (b.amount > 0 ? rupees(b.amount) : 'Free');

/** Template body variables per event, in order. Keep in sync with the templates in HelloTick. */
export const TEMPLATE_PARAMS = {
  turf_booking_confirmed_customer: (b) => [b.customerName, place(b), when(b), paidText(b)],
  turf_booking_confirmed_owner: (b) => [
    b.turfName,
    b.court,
    when(b),
    b.customerName,
    b.customerPhone ?? '-',
    paidText(b),
  ],
  turf_booking_confirmed_team: (b) => [place(b), when(b), b.customerName, paidText(b)],
  turf_booking_cancelled: (b, note) => [b.customerName, place(b), when(b), note || '-'],
};

export const turfBookingMessages = {
  turf_booking_confirmed_customer: (b) =>
    `Hi ${b.customerName}, your slot is booked! 🎉\n\n` +
    `🏟️ ${place(b)}\n📅 ${when(b)}\n` +
    (b.sport ? `⚽ ${b.sport}${b.format ? ` · ${b.format}` : ''}\n` : '') +
    `💰 ${b.amount > 0 ? `Paid: ${rupees(b.amount)}` : 'Free booking'}\n\n` +
    `See or cancel it in the TurfBuddie app. - Turf Buddie`,

  turf_booking_confirmed_owner: (b) =>
    `New booking at ${b.turfName}! 🏟️\n\n` +
    `📍 ${b.court}\n📅 ${when(b)}\n👤 ${b.customerName}, ${b.customerPhone ?? '-'}\n` +
    `💰 ${b.amount > 0 ? `Paid online: ${rupees(b.amount)}` : 'Free booking'}\n\n` +
    `See your bookings in the TurfBuddie Partner app. - Turf Buddie`,

  turf_booking_confirmed_team: (b) =>
    `Turf slot booked: ${place(b)}\n📅 ${when(b)}\n👤 ${b.customerName}\n💰 ${paidText(b)}`,

  turf_booking_cancelled: (b, note) =>
    `Hi ${b.customerName}, your booking at ${place(b)} on ${formatIst(b.start)} is cancelled.` +
    (note ? `\n\n${note}` : '') +
    ' - Turf Buddie',
};

async function send(event, phone, booking, extra, log) {
  if (!phone) return 'skipped';
  try {
    const template = config.whatsapp.turfBookingTemplates[event];
    const result = template
      ? await sendWhatsAppTemplate(phone, template, TEMPLATE_PARAMS[event](booking, extra), {
          log,
          event,
        })
      : await sendWhatsAppText(phone, turfBookingMessages[event](booking, extra), { log, event });
    return result.ok ? 'sent' : 'failed';
  } catch (err) {
    log.warn({ err, event }, 'Turf booking WhatsApp message failed');
    return 'failed';
  }
}

/** The owner's WhatsApp number (admin-created owners store `mobile`, older ones `phone`). */
async function ownerPhone(ownerId) {
  if (!ownerId) return null;
  const owner = await ownersRepository.findById(ownerId).catch(() => null);
  return owner?.raw?.mobile || owner?.phone || null;
}

export const turfBookingNotifications = {
  /** Booking confirmed: customer, owner and the TurfBuddie team numbers (+ push, both apps). */
  async confirmed(booking, log = logger) {
    const pushed = roleNotifications.turfBookingConfirmed(booking, log);
    const result = {
      customer: await send(
        'turf_booking_confirmed_customer',
        booking.customerPhone,
        booking,
        null,
        log,
      ),
      owner: await send(
        'turf_booking_confirmed_owner',
        await ownerPhone(booking.ownerId),
        booking,
        null,
        log,
      ),
      team: [],
    };
    for (const number of config.whatsapp.turfBookingAlertNumbers) {
      result.team.push(await send('turf_booking_confirmed_team', number, booking, null, log));
    }
    log.info({ turfBookingId: booking.id, ...result }, 'Turf booking confirmed notifications');
    await pushed;
    return result;
  },

  /** Booking cancelled (by the owner, a cancelled date, or a payment that came too late). */
  async cancelled(booking, note, log = logger) {
    const pushed = roleNotifications.turfBookingCancelled(booking, note, log);
    const status = await send('turf_booking_cancelled', booking.customerPhone, booking, note, log);
    await pushed;
    log.info(
      { turfBookingId: booking.id, customer: status },
      'Turf booking cancelled notification',
    );
    return status;
  },
};
