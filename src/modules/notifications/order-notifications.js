/**
 * Order notification dispatcher (Orders API). The order code calls one method per event and
 * does not wait for it (`void orderNotifications.x(...)`); nothing here ever throws, so a
 * WhatsApp or email outage cannot block or roll back an order.
 *
 *   splitCreated  each teammate: their share, the split breakdown, their own Razorpay Payment Link and the
 *                 hold window; the organizer: a summary   (NOTIFY_SPLIT_INVITE[_ORGANIZER])
 *   confirmed     FULL: the player; SPLIT: everyone        (NOTIFY_BOOKING_CONFIRMED)
 *   closed        cancelled / expired: the organizer, and teammates whose money was not
 *                 captured (captured shares get the refund message instead) (NOTIFY_ORDER_CLOSED)
 *   groupPaymentLinks  group booking created: every member gets their own Razorpay Payment
 *                 Link, share and deadline                       (NOTIFY_GROUP_PAYMENT_LINK)
 *   latePayment   a payment that arrived after the order was closed (Checkout cancelled,
 *                 hold over): the payer is told it is refunded           (NOTIFY_ORDER_CLOSED)
 *   groupRefund   group booking: a member who paid, once their refund is initiated
 *                 (refund id and amount); never sent to members who did not pay
 *                                                                 (NOTIFY_GROUP_REFUND)
 *
 * Push (FCM) is a third channel of the events above, except the organizer's split summary
 * (they just made it in the app). Push-only events:
 *   sharePaid        split: a teammate paid, the organizer sees the progress
 *   paymentReminder  split / group: the hold ends soon (unpaid members; the organizer)
 *   gameReminder     confirmed booking: before the game, every player
 *   ownerBooked      confirmed booking: the turf owner
 * The push recipient is the share's account (`uid`), else the account with the share's phone.
 *
 * Each (event, recipient, channel) is claimed in notificationDeliveries first, so repeats
 * (webhook retries, a second confirm) never message anyone twice. Channels are switched by
 * ENABLE_WHATSAPP_NOTIFICATIONS / ENABLE_EMAIL_NOTIFICATIONS / ENABLE_PUSH_NOTIFICATIONS; a
 * disabled channel, a missing email / phone or a person without the app is recorded as
 * "skipped".
 */
import { config } from '#src/config/index.js';
import { logger } from '#src/core/logger.js';
import { turfsRepository } from '#src/modules/turfs/turfs.repository.js';

import {
  deliveryId,
  notificationDeliveriesRepository,
} from './notification-deliveries.repository.js';
import { orderMessages } from './order-messages.js';
import { emailProvider } from './providers/email.provider.js';
import { pushProvider } from './providers/push.provider.js';
import { orderPush } from './push-messages.js';
import { whatsappProvider } from './providers/whatsapp.provider.js';
import { logUnsentSplitMessage, splitPaymentLogOnly } from './split-payment-delivery.js';

export const NOTIFICATION_EVENT = Object.freeze({
  SPLIT_INVITE: 'split_invite',
  SPLIT_ORGANIZER: 'split_organizer',
  BOOKING_CONFIRMED: 'booking_confirmed',
  ORDER_CLOSED: 'order_closed',
  GROUP_PAYMENT_LINK: 'group_payment_link',
  GROUP_REFUND: 'group_refund_initiated',
  LATE_PAYMENT_REFUND: 'late_payment_refund',
  // Push only.
  SPLIT_SHARE_PAID: 'split_share_paid',
  SPLIT_PAYMENT_REMINDER: 'split_payment_reminder',
  BOOKING_REMINDER: 'booking_reminder',
  OWNER_NEW_BOOKING: 'owner_new_booking',
});

const PAID_SHARE = ['authorized', 'captured'];

/**
 * Sends one message to one recipient on each channel the message has content for
 * (`whatsapp`, `email`, `push`). @returns {Promise<object[]>}
 */
async function deliver(order, event, recipient, message, log) {
  const channels = [];
  if (message.whatsapp) {
    channels.push([
      whatsappProvider,
      () =>
        whatsappProvider.send({
          phone: recipient.phone,
          template: message.whatsapp.template,
          text: message.whatsapp.text,
          event,
          log,
        }),
    ]);
  }
  if (message.email) {
    channels.push([
      emailProvider,
      () => emailProvider.send({ to: recipient.email, ...message.email, event, log }),
    ]);
  }
  if (message.push) {
    channels.push([
      pushProvider,
      (deliveryKey) =>
        pushProvider.send({
          to: {
            uid: recipient.uid,
            phone: recipient.phone,
            kind: recipient.kind ?? 'user',
            role: recipient.role === 'owner' ? 'owner' : 'user',
          },
          ...message.push,
          event,
          ref: { orderId: order.id },
          // The delivery id (order x event x recipient) also names the stored notification.
          inboxKey: deliveryKey,
          log,
        }),
    ]);
  }
  const settled = await Promise.allSettled(
    channels.map(async ([provider, send]) => {
      const { channel } = provider;
      // deliveryKey: an event sent to the same person more than once (one push per payer).
      const id = deliveryId(order.id, event, recipient.deliveryKey ?? recipient.index, channel);
      const claim = await notificationDeliveriesRepository.claim(id, {
        orderId: order.id,
        event,
        recipientIndex: recipient.index,
        recipientRole: recipient.role ?? 'player',
        channel,
      });
      if (!claim.claimed) return { channel, status: 'duplicate', previous: claim.status };
      let result;
      try {
        result = await send(id);
      } catch (err) {
        result = { status: 'failed', error: err?.message ?? String(err) };
      }
      await notificationDeliveriesRepository
        .complete(id, result)
        .catch((err) => log.warn({ err, id }, 'Could not record a notification delivery'));
      return { channel, ...result };
    }),
  );
  return settled.map((s, i) =>
    s.status === 'fulfilled'
      ? { recipient: recipient.index, event, ...s.value }
      : {
          recipient: recipient.index,
          event,
          channel: channels[i][0].channel,
          status: 'failed',
          error: s.reason?.message ?? String(s.reason),
        },
  );
}

/** Runs the deliveries of one event; logs a summary; never throws. */
async function dispatch(order, event, jobs, log) {
  try {
    const results = (await Promise.all(jobs.map((job) => job()))).flat();
    const count = (status) => results.filter((r) => r.status === status).length;
    const summary = {
      sent: count('sent'),
      skipped: count('skipped'),
      failed: count('failed'),
      duplicate: count('duplicate'),
    };
    // Per recipient and channel, no contact details: "1:whatsapp:sent", "1:email:skipped".
    const deliveries = results.map(
      (r) => `${r.recipient}:${r.channel}:${r.status}${r.reason ? `(${r.reason})` : ''}`,
    );
    if (summary.failed) {
      log.warn(
        {
          orderId: order.id,
          event,
          ...summary,
          deliveries,
          failures: results.filter((r) => r.status === 'failed'),
        },
        'Some order notifications failed',
      );
    } else if (results.length) {
      log.info({ orderId: order.id, event, ...summary, deliveries }, 'Order notifications');
    }
    return results;
  } catch (err) {
    log.error({ err, orderId: order?.id, event }, 'Order notifications crashed');
    return [];
  }
}

const recipientOf = (share, order) => ({
  index: share.index,
  role: share.role,
  name: share.name,
  phone: share.phone,
  email: share.email,
  // The organizer's account is the order's; a teammate has one only if they joined in the app.
  uid: share.uid || (share.index === 0 ? order?.userUid : null) || null,
});

/** The message of an event on every channel: WhatsApp + email content, plus the push. */
const withPush = (message, event, order, share, extra = {}) => ({
  ...message,
  push: orderPush[event](order, share, extra),
});

/** SPLIT_PAYMENT_DELIVERY=log: one log line per member instead of WhatsApp + email. */
function logOnly(order, message, shares, urlOf, log) {
  for (const share of shares) {
    logUnsentSplitMessage(
      log,
      message,
      share,
      {
        orderId: order.id,
        ...(order.splitGroupId && { groupBookingId: order.splitGroupId }),
        memberIndex: share.index,
        role: share.role,
        amountPaise: share.amountPaise,
        ...(share.paymentLinkId && { paymentLinkId: share.paymentLinkId }),
        ...(share.refundId && { refundId: share.refundId, refundStatus: share.refundStatus }),
      },
      urlOf(share),
    );
  }
  return [];
}

export const orderNotifications = {
  /** Right after a SPLIT order (and its Razorpay orders) is created. */
  async splitCreated(order, log = logger) {
    if (order?.paymentMode !== 'split') return [];
    const { events } = config.notifications;
    if (splitPaymentLogOnly()) {
      const teammates = events.splitInvite ? order.shares.slice(1) : [];
      return logOnly(order, 'Split payment invite', teammates, (s) => s.paymentLinkUrl, log);
    }
    const jobs = [];
    if (events.splitInvite) {
      for (const share of order.shares.slice(1)) {
        jobs.push(() =>
          deliver(
            order,
            NOTIFICATION_EVENT.SPLIT_INVITE,
            recipientOf(share, order),
            withPush(orderMessages.splitInvite(order, share), 'split_invite', order, share),
            log,
          ),
        );
      }
    }
    if (events.splitInviteOrganizer) {
      jobs.push(() =>
        deliver(
          order,
          NOTIFICATION_EVENT.SPLIT_ORGANIZER,
          recipientOf(order.shares[0], order),
          orderMessages.splitOrganizer(order), // no push: the organizer is in the app
          log,
        ),
      );
    }
    return dispatch(order, 'split_created', jobs, log);
  },

  /** The order is confirmed (FULL captured, or every SPLIT share captured). */
  async confirmed(order, log = logger) {
    if (!order || !config.notifications.events.bookingConfirmed) return [];
    if (order.paymentMode === 'split' && splitPaymentLogOnly()) {
      return logOnly(order, 'Split booking confirmation', order.shares, () => null, log);
    }
    const jobs = order.shares.map(
      (share) => () =>
        deliver(
          order,
          NOTIFICATION_EVENT.BOOKING_CONFIRMED,
          recipientOf(share, order),
          withPush(orderMessages.bookingConfirmed(order, share), 'booking_confirmed', order, share),
          log,
        ),
    );
    return dispatch(order, NOTIFICATION_EVENT.BOOKING_CONFIRMED, jobs, log);
  },

  /**
   * The order was cancelled or expired. `order` is the order after closing (share statuses
   * say what happened to each payment). A FULL order the player cancelled is not notified.
   */
  async closed(order, { expired, byPlayer = false } = {}, log = logger) {
    if (!order || !config.notifications.events.orderClosed) return [];
    if (order.paymentMode === 'full' && byPlayer) return [];
    // Group bookings: members who paid get the refund message (groupRefund) instead.
    const recipients = order.shares.filter((s) =>
      order.splitChannel === 'payment_link'
        ? s.status !== 'captured'
        : s.index === 0 || s.status !== 'captured',
    );
    if (order.paymentMode === 'split' && splitPaymentLogOnly()) {
      return logOnly(order, 'Split booking cancellation', recipients, () => null, log);
    }
    const jobs = recipients.map(
      (share) => () =>
        deliver(
          order,
          NOTIFICATION_EVENT.ORDER_CLOSED,
          recipientOf(share, order),
          withPush(
            orderMessages.orderClosed(order, share, { expired }),
            'order_closed',
            order,
            share,
            {
              expired,
            },
          ),
          log,
        ),
    );
    return dispatch(order, NOTIFICATION_EVENT.ORDER_CLOSED, jobs, log);
  },

  /**
   * A payment that arrived after the order was closed: tells that payer (`shareIndex`) it is
   * refunded. Its own event, so the earlier closed message does not block it.
   */
  async latePayment(order, shareIndex, log = logger) {
    if (!order || !config.notifications.events.orderClosed) return [];
    const share = order.shares.find((s) => s.index === shareIndex);
    if (!share) return [];
    if (order.paymentMode === 'split' && splitPaymentLogOnly()) {
      return logOnly(order, 'Late split payment', [share], () => null, log);
    }
    const job = () =>
      deliver(
        order,
        NOTIFICATION_EVENT.LATE_PAYMENT_REFUND,
        recipientOf(share, order),
        withPush(orderMessages.latePayment(order, share), 'late_payment_refund', order, share),
        log,
      );
    return dispatch(order, NOTIFICATION_EVENT.LATE_PAYMENT_REFUND, [job], log);
  },

  /** Group booking created: each member's own payment link, share and deadline. */
  async groupPaymentLinks(order, log = logger) {
    if (!order || !config.notifications.events.groupPaymentLink) return [];
    if (splitPaymentLogOnly()) {
      return logOnly(order, 'Group payment link', order.shares, (s) => s.paymentLinkUrl, log);
    }
    const jobs = order.shares.map(
      (share) => () =>
        deliver(
          order,
          NOTIFICATION_EVENT.GROUP_PAYMENT_LINK,
          recipientOf(share, order),
          withPush(
            orderMessages.groupPaymentLink(order, share),
            'group_payment_link',
            order,
            share,
          ),
          log,
        ),
    );
    return dispatch(order, NOTIFICATION_EVENT.GROUP_PAYMENT_LINK, jobs, log);
  },

  /**
   * Group booking: a member's refund was initiated (`share` = their share with the refund id).
   * Only for members whose payment was captured; at most once per member and channel.
   */
  async groupRefund(order, share, log = logger) {
    if (!order || !share || !config.notifications.events.groupRefund) return [];
    if (share.status !== 'captured') return [];
    if (splitPaymentLogOnly())
      return logOnly(order, 'Group refund notice', [share], () => null, log);
    return dispatch(
      order,
      NOTIFICATION_EVENT.GROUP_REFUND,
      [
        () =>
          deliver(
            order,
            NOTIFICATION_EVENT.GROUP_REFUND,
            recipientOf(share, order),
            withPush(
              orderMessages.groupRefund(order, share),
              'group_refund_initiated',
              order,
              share,
            ),
            log,
          ),
      ],
      log,
    );
  },

  /**
   * Split: a teammate's payment went through (`payerIndex`); the organizer sees who paid and
   * who is still missing. Not sent when the organizer paid, or for the last payment (the
   * confirmation follows). Push only, once per payer.
   */
  async sharePaid(order, payerIndex, log = logger) {
    if (!order || order.paymentMode !== 'split' || payerIndex === 0) return [];
    if (splitPaymentLogOnly()) return [];
    const payer = order.shares.find((s) => s.index === payerIndex);
    if (!payer || order.shares.every((s) => PAID_SHARE.includes(s.status))) return [];
    const organizer = order.shares[0];
    const job = () =>
      deliver(
        order,
        NOTIFICATION_EVENT.SPLIT_SHARE_PAID,
        { ...recipientOf(organizer, order), deliveryKey: `0-from-${payerIndex}` },
        { push: orderPush.split_share_paid(order, organizer, { payer }) },
        log,
      );
    return dispatch(order, NOTIFICATION_EVENT.SPLIT_SHARE_PAID, [job], log);
  },

  /**
   * Split / group, still collecting: the hold ends in `minutesLeft` minutes. Each unpaid
   * member is asked to pay; the organizer, if they paid, is told who is missing. Push only,
   * once per order and person (notification jobs).
   */
  async paymentReminder(order, minutesLeft, log = logger) {
    if (!order || order.paymentMode !== 'split' || splitPaymentLogOnly()) return [];
    const unpaid = order.shares.filter((s) => !PAID_SHARE.includes(s.status));
    if (!unpaid.length) return [];
    const organizer = order.shares[0];
    const recipients = unpaid.includes(organizer) ? unpaid : [organizer, ...unpaid];
    const jobs = recipients.map(
      (share) => () =>
        deliver(
          order,
          NOTIFICATION_EVENT.SPLIT_PAYMENT_REMINDER,
          recipientOf(share, order),
          { push: orderPush.split_payment_reminder(order, share, { minutesLeft }) },
          log,
        ),
    );
    return dispatch(order, NOTIFICATION_EVENT.SPLIT_PAYMENT_REMINDER, jobs, log);
  },

  /** Confirmed booking, before the game: every player. Push only, once per person. */
  async gameReminder(order, startsAt, log = logger) {
    if (!order) return [];
    const jobs = order.shares.map(
      (share) => () =>
        deliver(
          order,
          NOTIFICATION_EVENT.BOOKING_REMINDER,
          recipientOf(share, order),
          { push: orderPush.booking_reminder(order, share, { startsAt }) },
          log,
        ),
    );
    return dispatch(order, NOTIFICATION_EVENT.BOOKING_REMINDER, jobs, log);
  },

  /** Confirmed booking: the turf owner (owner app). Push only, once per order. */
  async ownerBooked(order, log = logger) {
    if (!order?.turfId) return [];
    try {
      const turf = await turfsRepository.findById(order.turfId);
      if (!turf?.ownerId) return [];
      const owner = {
        index: 'owner',
        role: 'owner',
        uid: turf.ownerId,
        kind: 'owner',
        phone: null,
        email: null,
      };
      const job = () =>
        deliver(
          order,
          NOTIFICATION_EVENT.OWNER_NEW_BOOKING,
          owner,
          { push: orderPush.owner_new_booking(order) },
          log,
        );
      return dispatch(order, NOTIFICATION_EVENT.OWNER_NEW_BOOKING, [job], log);
    } catch (err) {
      log.warn({ err, orderId: order.id }, 'Owner booking push failed');
      return [];
    }
  },
};
