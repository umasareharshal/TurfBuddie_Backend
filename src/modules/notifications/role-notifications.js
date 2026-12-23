/**
 * Push notifications for the events that had none, for every side of the platform: the
 * player (user), the turf owner (Partner App), coaches and admins. Built on
 * pushNotifications.send, so each push is also stored in the recipient's in-app list
 * (GET /api/notifications) and is sent at most once per recipient (the `once` keys).
 *
 * Already covered elsewhere (not repeated here):
 *   online booking confirmed (player + owner), split / group payments, refunds started,
 *   reminders                                        order-notifications.js
 *   coach trial booked / reschedule proposed / accepted / declined / cancelled
 *                                                     trial-notifications.js
 *   coaching plans                                    plan-notifications.js
 *
 * Never throws and is safe to leave un-awaited: a notification must never affect a booking.
 */
import { config } from '#src/config/index.js';
import { logger } from '#src/core/logger.js';
import { adminsRepository } from '#src/modules/admins/admins.repository.js';
import { formatIst } from '#src/modules/coaching/trial-time.js';

import { pushNotifications } from './push-notifications.js';

const rupees = (n) =>
  `₹${Number(n || 0).toLocaleString('en-IN', { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;
const fromPaise = (p) => Math.round(Number(p || 0)) / 100;
const hoursText = (labels) => labels.join(', ');

export const ROLE_EVENT = Object.freeze({
  TURF_BOOKING_CONFIRMED: 'turf_booking_confirmed',
  OWNER_TURF_BOOKING: 'owner_turf_booking',
  TURF_BOOKING_CANCELLED: 'turf_booking_cancelled',
  OWNER_TURF_BOOKING_CANCELLED: 'owner_turf_booking_cancelled',
  OFFLINE_BOOKING_CREATED: 'offline_booking_created',
  TURF_SLOTS_DISABLED: 'turf_slots_disabled',
  TURF_SLOTS_ENABLED: 'turf_slots_enabled',
  REFUND_COMPLETED: 'refund_completed',
  ACCOUNT_DELETION_REQUESTED: 'account_deletion_requested',
  ACCOUNT_DELETION_STATUS: 'account_deletion_status',
});

const owner = (uid) => (uid ? { uid, kind: 'owner', role: 'owner' } : null);
const user = (uid, role = 'user') => (uid ? { uid, role } : null);

/** Every admin (admins collection), except the one who did it. */
async function admins(exceptUid = null) {
  try {
    return (await adminsRepository.list())
      .map((a) => a.uid || a.id)
      .filter((uid) => uid && uid !== exceptUid)
      .map((uid) => ({ uid, role: 'admin' }));
  } catch (err) {
    logger.warn({ err }, 'Could not list admins for notifications');
    return [];
  }
}

const adminsWant = (event) => config.notifications.adminEvents.includes(event);

/** Who acted, as the other side reads it. */
const actorText = (role) => (role === 'admin' ? 'TurfBuddie admin' : 'The turf owner');

async function safely(what, task, log) {
  try {
    return await task();
  } catch (err) {
    log.warn({ err }, `${what} notifications failed`);
    return [];
  }
}

export const rolePush = {
  turf_booking_confirmed: (b) => ({
    title: 'Slot booked ✅',
    body: `${b.turfName}, ${b.court} · ${formatIst(b.start)}. ${b.amount > 0 ? `Paid ${rupees(b.amount)}.` : 'Free booking.'}`,
    data: { screen: 'turf_booking', turfBookingId: b.id, turfId: b.turfId },
  }),
  owner_turf_booking: (b) => ({
    title: `New booking: ${b.turfName}`,
    body: `${b.customerName ?? 'A player'} · ${b.court}, ${formatIst(b.start)}. ${b.amount > 0 ? `Paid online ${rupees(b.amount)}.` : 'Free booking.'}`,
    data: { screen: 'owner_booking', turfBookingId: b.id, turfId: b.turfId },
  }),
  turf_booking_cancelled: (b, note) => ({
    title: 'Booking cancelled',
    body:
      `${b.turfName}, ${formatIst(b.start)} is cancelled.` +
      (b.refundAmount > 0 ? ` Refund of ${rupees(b.refundAmount)} started.` : '') +
      (note ? ` ${note}` : ''),
    data: { screen: 'turf_booking', turfBookingId: b.id, turfId: b.turfId },
  }),
  owner_turf_booking_cancelled: (b) => ({
    title: `Booking cancelled: ${b.turfName}`,
    body: `${b.customerName ?? 'The player'} cancelled ${b.court}, ${formatIst(b.start)}. The slot is free again.`,
    data: { screen: 'owner_booking', turfBookingId: b.id, turfId: b.turfId },
  }),
  offline_booking_created: (x, side) => ({
    title: side === 'customer' ? `Booked at ${x.turfName}` : `Offline booking: ${x.turfName}`,
    body:
      side === 'customer'
        ? `${x.date} · ${hoursText(x.timeSlots)}. ${x.paymentStatus === 'paid' ? `Paid ${rupees(x.amount)}.` : `Pay ${rupees(x.amount)} at the venue.`}`
        : `${actorText(x.actorRole)} booked ${x.date} · ${hoursText(x.timeSlots)} for ${x.customerName ?? 'a walk-in'} (${rupees(x.amount)}, ${x.paymentStatus === 'paid' ? 'paid' : 'due'}).`,
    data: {
      screen: side === 'customer' ? 'bookings' : 'owner_schedule',
      turfId: x.turfId,
      offlineBookingId: x.bookingId,
      date: x.date,
    },
  }),
  turf_slots_disabled: (x) => ({
    title: `Slots closed: ${x.turfName}`,
    body: `${actorText(x.actorRole)} closed ${x.date} · ${hoursText(x.timeSlots)}${x.reason ? ` (${x.reason})` : ''}.`,
    data: { screen: 'owner_schedule', turfId: x.turfId, date: x.date },
  }),
  turf_slots_enabled: (x) => ({
    title: `Slots open: ${x.turfName}`,
    body: `${actorText(x.actorRole)} opened ${x.date} · ${hoursText(x.timeSlots)} for booking again.`,
    data: { screen: 'owner_schedule', turfId: x.turfId, date: x.date },
  }),
  refund_completed: (x) => ({
    title: `Refund of ${rupees(x.amount)} completed`,
    body: 'The bank has processed your refund. It can take a few days to show in your account.',
    data: { screen: 'payments', paymentId: x.paymentId ?? null, refundId: x.refundId ?? null },
  }),
  account_deletion_requested: (r) => ({
    title: 'Account deletion request',
    body: `${r.name ?? 'A user'} (${r.role}) asked to delete their account.${r.reason ? ` Reason: ${r.reason}` : ''}`,
    data: { screen: 'admin_account_deletion', requestId: r.id },
  }),
  account_deletion_status: (r) => ({
    title:
      {
        pending: 'Account deletion requested',
        approved: 'Account deletion approved',
        rejected: 'Account deletion declined',
        completed: 'Account deleted',
        cancelled: 'Account deletion cancelled',
      }[r.status] ?? 'Account deletion update',
    body:
      {
        pending: 'We received your request and will process it within 7 days.',
        approved: 'Your account will be deleted shortly.',
        rejected: r.adminNote || 'Your request could not be completed. Contact support for help.',
        completed: 'Your account and personal data have been deleted.',
        cancelled: 'Your account stays active.',
      }[r.status] ?? '',
    data: { screen: 'account_deletion', requestId: r.id, status: r.status },
  }),
};

export const roleNotifications = {
  /** Slot booking (turfBookings) confirmed: the player and the turf owner. */
  async turfBookingConfirmed(b, log = logger) {
    return safely(
      'Turf booking confirmed',
      async () => [
        ...(await pushNotifications.send(
          ROLE_EVENT.TURF_BOOKING_CONFIRMED,
          [user(b.userUid)],
          rolePush.turf_booking_confirmed(b),
          { once: `turf_booking_confirmed_${b.id}`, ref: { turfBookingId: b.id }, log },
        )),
        ...(await pushNotifications.send(
          ROLE_EVENT.OWNER_TURF_BOOKING,
          [owner(b.ownerId)],
          rolePush.owner_turf_booking(b),
          { once: `owner_turf_booking_${b.id}`, ref: { turfBookingId: b.id }, log },
        )),
      ],
      log,
    );
  },

  /**
   * Slot booking cancelled: the player (with the refund), and the owner when the player
   * cancelled (an owner / admin cancellation was their own action).
   */
  async turfBookingCancelled(b, note, log = logger) {
    return safely(
      'Turf booking cancelled',
      async () => [
        ...(await pushNotifications.send(
          ROLE_EVENT.TURF_BOOKING_CANCELLED,
          [user(b.userUid)],
          rolePush.turf_booking_cancelled(b, note),
          { once: `turf_booking_cancelled_${b.id}`, ref: { turfBookingId: b.id }, log },
        )),
        ...(b.cancelledBy === 'customer'
          ? await pushNotifications.send(
              ROLE_EVENT.OWNER_TURF_BOOKING_CANCELLED,
              [owner(b.ownerId)],
              rolePush.owner_turf_booking_cancelled(b),
              { once: `owner_turf_booking_cancelled_${b.id}`, ref: { turfBookingId: b.id }, log },
            )
          : []),
      ],
      log,
    );
  },

  /**
   * Offline booking: the registered customer; the owner when an admin booked on their turf;
   * the admins when the owner booked (ADMIN_NOTIFICATION_EVENTS).
   * @param {{ bookingId, turfId, turfName, ownerId, date, timeSlots, amount, paymentStatus,
   *           customerName, customerUid, actorRole, actorUid }} x
   */
  async offlineBookingCreated(x, log = logger) {
    const event = ROLE_EVENT.OFFLINE_BOOKING_CREATED;
    const opts = (who) => ({
      once: `offline_booking_${x.bookingId}_${who}`,
      ref: { turfId: x.turfId, offlineBookingId: x.bookingId },
      log,
    });
    return safely(
      'Offline booking',
      async () => {
        const staff =
          x.actorRole === 'admin'
            ? [owner(x.ownerId !== x.actorUid ? x.ownerId : null)]
            : adminsWant(event)
              ? await admins(x.actorUid)
              : [];
        const [customer, side] = await Promise.all([
          pushNotifications.send(
            event,
            [user(x.customerUid)],
            rolePush.offline_booking_created(x, 'customer'),
            opts('customer'),
          ),
          pushNotifications.send(
            event,
            staff,
            rolePush.offline_booking_created(x, 'staff'),
            opts('staff'),
          ),
        ]);
        return [...customer, ...side];
      },
      log,
    );
  },

  /**
   * Hours closed / opened: the owner when an admin did it, the admins when the owner did.
   * Players are not affected (only free hours can be closed or opened).
   * @param {'disabled' | 'enabled'} action
   */
  async slotsChanged(action, x, log = logger) {
    const event =
      action === 'disabled' ? ROLE_EVENT.TURF_SLOTS_DISABLED : ROLE_EVENT.TURF_SLOTS_ENABLED;
    if (!x.timeSlots.length) return [];
    return safely(
      'Turf slots changed',
      async () => {
        const to =
          x.actorRole === 'admin'
            ? [owner(x.ownerId !== x.actorUid ? x.ownerId : null)]
            : adminsWant(event)
              ? await admins(x.actorUid)
              : [];
        return pushNotifications.send(event, to, rolePush[event](x), {
          ref: { turfId: x.turfId, date: x.date },
          log,
        });
      },
      log,
    );
  },

  /** A refund reached the customer's bank (payments platform: slot bookings, trials, plans...). */
  async refundCompleted({ userUid, paymentId, refundId, amountPaise }, log = logger) {
    if (!userUid || !refundId) return [];
    return safely(
      'Refund completed',
      () =>
        pushNotifications.send(
          ROLE_EVENT.REFUND_COMPLETED,
          [user(userUid)],
          rolePush.refund_completed({ amount: fromPaise(amountPaise), paymentId, refundId }),
          { once: `refund_completed_${refundId}`, ref: { paymentId }, log },
        ),
      log,
    );
  },

  /** An Orders API share's refund reached the payer's bank. */
  async orderRefundCompleted(order, share, { refundId, amountPaise }, log = logger) {
    const uid = share?.uid || (share?.index === 0 ? order?.userUid : null) || null;
    if ((!uid && !share?.phone) || !refundId) return [];
    return safely(
      'Order refund completed',
      () =>
        pushNotifications.send(
          ROLE_EVENT.REFUND_COMPLETED,
          [{ uid, phone: uid ? null : share.phone, role: 'user' }],
          {
            ...rolePush.refund_completed({
              amount: fromPaise(amountPaise),
              paymentId: share.razorpayPaymentId,
              refundId,
            }),
            data: { screen: 'order', orderId: order.id, refundId },
          },
          { once: `refund_completed_${refundId}`, ref: { orderId: order.id }, log },
        ),
      log,
    );
  },

  /** A user, owner or coach asked to delete their account: the admins. */
  async accountDeletionRequested(request, log = logger) {
    const event = ROLE_EVENT.ACCOUNT_DELETION_REQUESTED;
    if (!adminsWant(event)) return [];
    return safely(
      'Account deletion request',
      async () =>
        pushNotifications.send(event, await admins(request.uid), rolePush[event](request), {
          once: `account_deletion_requested_${request.id}`,
          ref: { requestId: request.id },
          log,
        }),
      log,
    );
  },

  /** The request's status changed (or it was received): the account holder. */
  async accountDeletionStatus(request, log = logger) {
    return safely(
      'Account deletion status',
      () =>
        pushNotifications.send(
          ROLE_EVENT.ACCOUNT_DELETION_STATUS,
          [request.role === 'owner' ? owner(request.uid) : user(request.uid, request.role)],
          rolePush.account_deletion_status(request),
          {
            once: `account_deletion_${request.id}_${request.status}`,
            ref: { requestId: request.id },
            log,
          },
        ),
      log,
    );
  },
};
