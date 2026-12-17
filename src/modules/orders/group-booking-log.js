/**
 * Logs of group bookings (Razorpay Payment Link per member). In development (NODE_ENV
 * development) each milestone is also printed as a readable block with the members' names,
 * phones, emails and payment URLs, to follow a test payment end to end. Everywhere else only
 * ids, amounts and statuses are logged: no personal details and no payment URLs.
 * Secrets, card data and signatures are never logged (nothing here has access to them).
 */
import { config } from '#src/config/index.js';
import { money } from '#src/modules/notifications/order-messages.js';

const LINE = '=========================================';
const header = (title) => `========== ${title} ==========`;

/** SUCCESS | PENDING | FAILED: what a member's payment looks like to the organizer. */
export function memberPaymentStatus(share) {
  if (share.status === 'captured') return 'SUCCESS';
  if (share.status === 'failed') return 'FAILED';
  return 'PENDING';
}

const paidPaise = (shares) =>
  shares.filter((s) => s.status === 'captured').reduce((sum, s) => sum + s.amountPaise, 0);

const shares = (order) => order.raw?.shares ?? order.shares;
const groupId = (order) => order.splitGroupId ?? order.raw?.splitGroupId;

/** Fields safe to log anywhere (no personal details, no URLs). */
function memberFields(share) {
  return {
    memberIndex: share.index,
    amountPaise: share.amountPaise,
    paymentLinkId: share.paymentLinkId ?? null,
    paymentId: share.razorpayPaymentId ?? null,
    paymentStatus: memberPaymentStatus(share),
  };
}

export const groupBookingLog = {
  /** The group booking was created: the slot reservation and one block per member's link. */
  created(order, log) {
    const list = shares(order);
    log.info(
      {
        orderId: order.id,
        groupBookingId: groupId(order),
        turfId: order.turfId,
        monthSlot: order.monthSlot,
        timeSlots: order.timeSlots,
        members: list.length,
        amountPaise: order.amountPaise,
        expiresAt: order.holdExpiresAt,
      },
      'Group booking created: slot reserved until expiresAt, payment links generated',
    );
    for (const share of list) {
      log.info(
        { orderId: order.id, groupBookingId: groupId(order), ...memberFields(share) },
        'Group payment link generated',
      );
    }
    if (!config.isDevelopment) return;
    for (const share of list) {
      const block = [
        header('GROUP SPLIT PAYMENT'),
        '',
        `Group Booking ID: ${groupId(order)}`,
        '',
        `Member Name: ${share.name}`,
        `Phone: ${share.phone}`,
        `Email: ${share.email ?? '-'}`,
        '',
        `Individual Amount: ${money(share.amountPaise)}`,
        '',
        `Razorpay Payment Link ID: ${share.paymentLinkId}`,
        `Razorpay Payment URL: ${share.paymentLinkUrl}`,
        '',
        `Payment Status: ${memberPaymentStatus(share)}`,
        '',
        LINE,
      ].join('\n');
      log.info({ details: block }, 'GROUP SPLIT PAYMENT (development log)');
    }
  },

  /** A member paid: how far the group is. */
  progress(order, log) {
    const list = shares(order);
    const paid = paidPaise(list);
    log.info(
      {
        orderId: order.id,
        groupBookingId: groupId(order),
        paidMembers: list.filter((s) => s.status === 'captured').length,
        totalMembers: list.length,
        paidAmountPaise: paid,
        pendingAmountPaise: order.amountPaise - paid,
      },
      'Group payment progress',
    );
  },

  /** Everyone paid in time: one order, slots BOOKED. */
  confirmed(order, log) {
    const list = shares(order);
    log.info(
      {
        orderId: order.id,
        groupBookingId: groupId(order),
        paidAmountPaise: paidPaise(list),
        timeSlots: order.timeSlots,
      },
      'Group booking confirmed: order created, slots booked',
    );
    if (!config.isDevelopment) return;
    const block = [
      header('GROUP BOOKING CONFIRMED'),
      '',
      `Group Booking: ${groupId(order)}`,
      `Total Amount: ${money(order.amountPaise)}`,
      `Paid Amount: ${money(paidPaise(list))}`,
      '',
      ...list.map((s) => `Member ${s.index + 1} (${s.name}): ${memberPaymentStatus(s)}`),
      '',
      'Booking Status: CONFIRMED',
      'Order Status: CREATED',
      `Slot: ${order.timeSlots.join(', ')} (${order.monthSlot})`,
      'Slot Status: BOOKED',
      '',
      LINE,
    ].join('\n');
    log.info({ details: block }, 'GROUP BOOKING CONFIRMED (development log)');
  },

  /**
   * The group was cancelled or expired (after the refunds were requested): the slot is free
   * and every captured payment has a refund record.
   * @param {object} order the order after closing and refunding
   * @param {(share: object) => string} refundStatusOf NOT_REQUIRED | PENDING | INITIATED | ...
   */
  cancelled(order, refundStatusOf, log) {
    const list = shares(order);
    const collected = paidPaise(list);
    const refunds = list.filter((s) => s.status === 'captured');
    const initiated = refunds
      .filter((s) => ['INITIATED', 'PROCESSED'].includes(refundStatusOf(s)))
      .reduce((sum, s) => sum + (s.refundAmountPaise ?? s.amountPaise), 0);
    const expired = Boolean(order.raw?.expiredAt ?? order.expiredAt);
    const everConfirmed = Boolean(order.raw?.confirmedAt ?? order.confirmedAt);
    log.warn(
      {
        orderId: order.id,
        groupBookingId: groupId(order),
        status: order.status,
        reason: order.raw?.cancelReason ?? order.cancelReason,
        collectedPaise: collected,
        refundInitiatedPaise: initiated,
        timeSlots: order.timeSlots,
        refunds: refunds.map((s) => ({
          memberIndex: s.index,
          paymentId: s.razorpayPaymentId,
          refundId: s.refundId ?? null,
          amountPaise: s.refundAmountPaise ?? s.amountPaise,
          refundStatus: refundStatusOf(s),
        })),
      },
      'Group booking cancelled: slot released, captured payments refunded',
    );
    if (!config.isDevelopment) return;
    const block = [
      header('GROUP BOOKING CANCELLED'),
      '',
      `Group Booking ID: ${groupId(order)}`,
      '',
      `Reason: ${expired ? 'One or more members failed to pay' : (order.raw?.cancelReason ?? order.cancelReason)}`,
      ...(expired ? [`Deadline: ${config.payments.holdMinutes} Minutes Expired`] : []),
      '',
      `Total Booking Amount: ${money(order.amountPaise)}`,
      `Total Collected: ${money(collected)}`,
      '',
      `Booking Status: ${expired ? 'EXPIRED' : 'CANCELLED'}`,
      `Order Status: ${everConfirmed ? 'CANCELLED' : 'NOT CREATED'}`,
      '',
      `Slot: ${order.timeSlots.join(', ')} (${order.monthSlot})`,
      'Slot Status: AVAILABLE',
      '',
      '---------- AUTOMATIC REFUNDS ----------',
      '',
      ...list.flatMap((s) => [
        `Member: ${s.name}`,
        `Payment Amount: ${money(s.amountPaise)}`,
        `Payment Status: ${memberPaymentStatus(s)}`,
        `Refund Status: ${refundStatusOf(s)}`,
        ...(s.refundId ? [`Razorpay Refund ID: ${s.refundId}`] : []),
        ...(s.refundError && refundStatusOf(s) === 'FAILED'
          ? [`Refund Error: ${s.refundError}`]
          : []),
        '',
      ]),
      `Total Refund Initiated: ${money(initiated)}`,
      '',
      '============================================',
    ].join('\n');
    log.warn({ details: block }, 'GROUP BOOKING CANCELLED (development log)');
  },
};
