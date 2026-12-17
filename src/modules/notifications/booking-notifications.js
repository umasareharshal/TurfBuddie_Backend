/**
 * WhatsApp notifications after payments (port of lib/hellotick/automation.ts + messages.ts).
 *
 * Sent once, when a booking is actually confirmed (by /payment/verify OR the webhook,
 * whichever confirms it), plus split-payment completions, tournament registrations and
 * automatic refunds. With HELLOTICK_BOOKING_*_TEMPLATE set, approved templates are used
 * (they reach people outside the 24-hour window); otherwise plain text as before.
 * Never throws: a failed message must not affect the booking.
 *
 * Tournament registrations and refunds are also pushed to the person's phone (FCM), once
 * per payment, whether or not WhatsApp is on.
 */
import { config } from '#src/config/index.js';
import { runInBackground } from '#src/core/background.js';
import { logger } from '#src/core/logger.js';
import { ownersRepository } from '#src/modules/owners/owners.repository.js';
import { turfsRepository } from '#src/modules/turfs/turfs.repository.js';
import { usersRepository } from '#src/modules/users/users.repository.js';
import { sendWhatsAppTemplate, sendWhatsAppText } from '#src/modules/whatsapp/whatsapp-sender.js';

import { refundPush, tournamentPush } from './push-messages.js';
import { pushNotifications } from './push-notifications.js';

const money = (n) => Number(n || 0).toFixed(2);

export const messages = {
  customerConfirmation: (p) =>
    `Hi ${p.customerName}, your booking at *${p.turfName}* is confirmed! 🎉\n\n` +
    `📅 Date: ${p.date}\n⏰ Time: ${p.time}\n💰 Amount: ₹${p.amount}\n🆔 Booking ID: ${p.bookingId}\n` +
    (p.splitInfo ? `\n${p.splitInfo}\n` : '\n') +
    `See you on the field! - Turf Buddie`,

  ownerNotification: (p) =>
    `New booking at *${p.turfName}*! 🏟️\n\n` +
    `👤 Customer: ${p.customerName}\n📅 Date: ${p.date}\n⏰ Time: ${p.time}\n💰 Amount: ₹${p.amount}\n🆔 Booking ID: ${p.bookingId}\n\n` +
    `Check your Turf Buddie dashboard for full details.`,

  tournamentRegistration: (p) =>
    `Hi ${p.captainName}, *${p.teamName}* is registered for *${p.tournamentName}*! 🏆\n\n` +
    `💰 Fee paid: ₹${p.amount}\n🆔 Payment ID: ${p.paymentId}\n\nSee you at the tournament! - Turf Buddie`,

  refund: (p) =>
    `Hi ${p.name}, we could not complete your ${p.what}: ${p.reason}. ❌\n\n` +
    `Your payment of ₹${p.amount} has been refunded automatically.\n🆔 Payment ID: ${p.paymentId}\n\n` +
    `The refund reaches your account in 5-7 business days. - Turf Buddie`,
};

async function safely(task, log, what) {
  // ENABLE_WHATSAPP_NOTIFICATIONS=false switches these messages off too.
  if (!config.notifications.whatsapp.enabled) return { skipped: 'disabled' };
  try {
    return await task();
  } catch (err) {
    log.warn({ err }, `WhatsApp ${what} notification failed`);
    return null;
  }
}

const ownerPhone = (owner) => owner?.raw.mobile || owner?.phone || owner?.raw.phoneNumber || null;

export const bookingNotifications = {
  /**
   * @param {{ turfId: string, userUid: string, daySlot: string, monthSlot: string,
   *           timeSlots: string[], bookingId: string, amount: number, splitInfo?: string,
   *           customerPhone?: string, customerName?: string, notifyCustomer?: boolean }} b
   *   notifyCustomer false: owner only (the Orders API notifies the players itself)
   */
  async bookingConfirmed(b, log = logger) {
    return safely(
      async () => {
        const { notifications } = config.whatsapp;
        const [customer, turf] = await Promise.all([
          b.userUid ? usersRepository.findById(b.userUid) : null,
          turfsRepository.findById(b.turfId),
        ]);
        const owner = turf?.ownerId ? await ownersRepository.findById(turf.ownerId) : null;
        const p = {
          customerName: customer?.name || b.customerName || 'Customer',
          ownerName: owner?.name || 'Owner',
          turfName: turf?.raw.name || 'your turf',
          date: [b.daySlot, b.monthSlot].filter(Boolean).join(' '),
          time: b.timeSlots.join(', '),
          amount: money(b.amount),
          bookingId: b.bookingId,
          splitInfo: b.splitInfo,
        };
        const result = { customer: 'skipped', owner: 'skipped' };

        const toCustomer = customer?.phone || b.customerPhone;
        if (notifications.customer && toCustomer && b.notifyCustomer !== false) {
          const sent = notifications.customerTemplate
            ? await sendWhatsAppTemplate(
                toCustomer,
                notifications.customerTemplate,
                [p.customerName, p.turfName, p.date, p.time, p.amount, p.bookingId],
                { log, event: 'booking_confirmation_customer' },
              )
            : await sendWhatsAppText(toCustomer, messages.customerConfirmation(p), {
                log,
                event: 'booking_confirmation_customer',
              });
          result.customer = sent.ok ? 'sent' : 'failed';
        }
        const toOwner = ownerPhone(owner);
        if (notifications.owner && toOwner) {
          const sent = notifications.ownerTemplate
            ? await sendWhatsAppTemplate(
                toOwner,
                notifications.ownerTemplate,
                [p.turfName, p.customerName, p.date, p.time, p.amount, p.bookingId],
                { log, event: 'booking_notification_owner' },
              )
            : await sendWhatsAppText(toOwner, messages.ownerNotification(p), {
                log,
                event: 'booking_notification_owner',
              });
          result.owner = sent.ok ? 'sent' : 'failed';
        }
        log.info({ bookingId: b.bookingId, ...result }, 'Booking notifications');
        return result;
      },
      log,
      'booking',
    );
  },

  /**
   * @param {{ captainPhone?: string, captainName?: string, teamName: string,
   *           tournamentName: string, amount: number, paymentId: string, userUid?: string,
   *           tournamentId?: string, teamId?: string }} p
   */
  async tournamentRegistered(p, log = logger) {
    runInBackground(
      pushNotifications.send(
        'tournament_registered',
        [{ uid: p.userUid ?? null, phone: p.userUid ? null : (p.captainPhone ?? null) }],
        tournamentPush.tournament_registered(p),
        {
          once: p.paymentId ? `tournament_registered_${p.paymentId}` : null,
          ref: { tournamentId: p.tournamentId ?? null },
          log,
        },
      ),
    );
    return safely(
      () =>
        sendWhatsAppText(
          p.captainPhone,
          messages.tournamentRegistration({ ...p, amount: money(p.amount) }),
          {
            log,
            event: 'tournament_registration',
          },
        ),
      log,
      'tournament',
    );
  },

  /** @param {{ phone?: string, userUid?: string, name?: string, what: string, reason: string, amount: number, paymentId: string }} p */
  async refunded(p, log = logger) {
    runInBackground(
      pushNotifications.send(
        'payment_refunded',
        [{ uid: p.userUid ?? null, phone: p.userUid ? null : (p.phone ?? null) }],
        refundPush(p),
        { once: p.paymentId ? `refund_${p.paymentId}` : null, log },
      ),
    );
    return safely(
      async () => {
        const user = !p.phone && p.userUid ? await usersRepository.findById(p.userUid) : null;
        const phone = p.phone || user?.phone;
        if (!phone) return { ok: false, error: 'No phone number' };
        return sendWhatsAppText(
          phone,
          messages.refund({ ...p, name: p.name || user?.name || 'there', amount: money(p.amount) }),
          { log, event: 'refund' },
        );
      },
      log,
      'refund',
    );
  },
};
