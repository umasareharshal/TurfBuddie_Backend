/**
 * Content of the order notifications: for each event, the HelloTick template variables
 * ({{1}}, {{2}}, ... in the order documented in docs/notifications.md), the plain-text
 * fallback, and the email (subject from config, HTML + text). Pure functions: no I/O.
 */
import { config } from '#src/config/index.js';

const escape = (value) =>
  String(value ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );

/** ₹558 / ₹508.50 / ₹1,016.50 */
export function money(paise) {
  const rupees = Math.round(paise) / 100;
  const whole = Number.isInteger(rupees);
  return `₹${rupees.toLocaleString('en-IN', {
    minimumFractionDigits: whole ? 0 : 2,
    maximumFractionDigits: 2,
  })}`;
}

// Dates are formatted by hand: toLocaleString output differs between ICU versions.
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const IST_OFFSET_MS = 330 * 60_000; // India has no daylight saving time

/** "Sun, 14 Mar 2027" from bookingDate, else "Sunday, 14 Mar". */
export function playDate(order) {
  const d = order.bookingDate ? new Date(`${order.bookingDate}T00:00:00Z`) : null;
  if (d && !Number.isNaN(d.getTime())) {
    return `${WEEKDAYS[d.getUTCDay()]}, ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
  }
  return [order.daySlot, order.monthSlot].filter(Boolean).join(', ');
}

/** "4:30 pm, 1 Dec" in India time. */
export function indiaTime(date) {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return '';
  const ist = new Date(date.getTime() + IST_OFFSET_MS);
  const hours = ist.getUTCHours();
  const minutes = String(ist.getUTCMinutes()).padStart(2, '0');
  const clock = `${hours % 12 || 12}:${minutes} ${hours < 12 ? 'am' : 'pm'}`;
  return `${clock}, ${ist.getUTCDate()} ${MONTHS[ist.getUTCMonth()]}`;
}

/** Fills {placeholders} of a configured subject. Unknown placeholders are left as they are. */
export function fillSubject(subject, vars) {
  return subject.replace(/\{(\w+)\}/g, (match, key) =>
    vars[key] !== undefined ? String(vars[key]) : match,
  );
}

/** How the total was divided, in one sentence. */
export function splitBreakdown(order) {
  const shares = order.shares;
  const total = money(order.amountPaise);
  const teammate = shares[1]?.amountPaise ?? shares[0].amountPaise;
  const extra = shares[0].amountPaise - teammate;
  if (extra === 0)
    return `${total} split equally between ${shares.length}: ${money(teammate)} each`;
  return (
    `${total} split equally between ${shares.length}: ${money(teammate)} each, ` +
    `the organizer pays ${money(shares[0].amountPaise)} (the extra ${money(extra)} of rounding)`
  );
}

/** Variables shared by every order message. */
function orderVars(order) {
  return {
    orderId: order.id,
    turfName: order.turfName || 'the turf',
    sportFormat: [order.sport, order.format].filter(Boolean).join(' · ') || 'Turf booking',
    date: playDate(order),
    timeSlots: order.timeSlots.join(', '),
    totalAmount: money(order.amountPaise),
    organizerName: order.shares[0]?.name || order.userDetails?.fullName || 'Your friend',
    splitCount: order.shares.length,
    holdMinutes: config.payments.holdMinutes,
    expiresAt: indiaTime(order.holdExpiresAt),
  };
}

// ---- email layout -------------------------------------------------------------------------

function row(label, value, big = false) {
  return (
    `<tr><td style="padding:6px 0;font-size:12px;color:#15803d;text-transform:uppercase;font-weight:700;width:38%">${escape(label)}</td>` +
    `<td style="padding:6px 0;font-size:${big ? 22 : 15}px;color:${big ? '#16a34a' : '#111827'};font-weight:${big ? 800 : 600}">${escape(value)}</td></tr>`
  );
}

function layout({ heading, intro, rows, button, notes, orderId }) {
  return `<!doctype html><html lang="en"><body style="margin:0;background:#f3f4f6;font-family:Arial,sans-serif">
<div style="max-width:560px;margin:24px auto;background:#fff;border-radius:12px;overflow:hidden">
<div style="background:#16a34a;padding:24px"><h1 style="margin:0;color:#fff;font-size:22px">${escape(heading)}</h1></div>
<div style="padding:24px">
<p style="margin:0 0 16px;font-size:15px;color:#111827;line-height:1.6">${escape(intro)}</p>
<table role="presentation" style="width:100%;border-collapse:collapse">${rows.map((r) => row(...r)).join('')}</table>
${button ? `<p style="margin:20px 0"><a href="${escape(button.href)}" style="display:inline-block;background:#16a34a;color:#fff;text-decoration:none;padding:12px 24px;border-radius:8px;font-weight:700">${escape(button.label)}</a></p>` : ''}
${notes.map((n) => `<p style="margin:12px 0 0;font-size:13px;color:#4b5563;line-height:1.6">${escape(n)}</p>`).join('')}
</div><div style="padding:16px 24px;background:#f9fafb;font-size:12px;color:#6b7280">TurfBuddie · Order ${escape(orderId)}</div></div></body></html>`;
}

function textEmail({ greeting, intro, rows, link, notes }) {
  return [
    greeting,
    '',
    intro,
    '',
    ...rows.map(([label, value]) => `${label}: ${value}`),
    ...(link ? ['', `Pay here: ${link}`] : []),
    '',
    ...notes,
    '',
    '- TurfBuddie',
  ].join('\n');
}

function email({ subjectTemplate, vars, heading, greeting, intro, rows, button, notes }) {
  return {
    subject: fillSubject(subjectTemplate, vars),
    html: layout({
      heading,
      intro: `${greeting} ${intro}`,
      rows,
      button,
      notes,
      orderId: vars.orderId,
    }),
    text: textEmail({ greeting, intro, rows, link: button?.href, notes }),
  };
}

const VOID_NOTE = 'Any amount you paid is being refunded in full to the original payment method.';

// ---- events -------------------------------------------------------------------------------

export const orderMessages = {
  /**
   * Split 'n Pay: a teammate's invite with their share and their own Razorpay Payment Link
   * (the only link in the message).
   */
  splitInvite(order, share) {
    const vars = {
      ...orderVars(order),
      name: share.name,
      shareAmount: money(share.amountPaise),
      breakdown: splitBreakdown(order),
      payLink: share.paymentLinkUrl ?? '',
    };
    const holdNote =
      `The slot is held for ${vars.holdMinutes} minutes (until ${vars.expiresAt}). ` +
      'The booking is confirmed only when everyone has paid; if not, everyone who paid gets a full refund to the original payment method.';
    const rows = [
      ['Organizer', vars.organizerName],
      ['Venue', vars.turfName],
      ['Game', vars.sportFormat],
      ['Date', vars.date],
      ['Time', vars.timeSlots],
      ['Total', vars.totalAmount],
      ['Split', vars.breakdown],
      ['Your share', vars.shareAmount, true],
    ];
    return {
      vars,
      whatsapp: {
        template: {
          name: config.notifications.whatsapp.templates.splitInvite,
          params: [
            vars.name,
            vars.organizerName,
            vars.turfName,
            vars.sportFormat,
            vars.date,
            vars.timeSlots,
            vars.totalAmount,
            vars.splitCount,
            vars.shareAmount,
            vars.breakdown,
            vars.payLink,
            vars.holdMinutes,
            vars.expiresAt,
          ],
        },
        text:
          `Hi ${vars.name}, ${vars.organizerName} added you to a turf booking on TurfBuddie. ⚽\n\n` +
          `🏟️ ${vars.turfName} (${vars.sportFormat})\n📅 ${vars.date}\n⏰ ${vars.timeSlots}\n\n` +
          `💰 Total ${vars.totalAmount}, split between ${vars.splitCount}\n${vars.breakdown}\n` +
          `👉 Your share: *${vars.shareAmount}*\n\nPay here: ${vars.payLink}\n\n⏳ ${holdNote}`,
      },
      email: email({
        subjectTemplate: config.notifications.email.subjects.splitInvite,
        vars,
        heading: "You're invited to split a turf booking",
        greeting: `Hi ${vars.name},`,
        intro: `${vars.organizerName} booked a slot and added you as a teammate. Pay your share to lock it in.`,
        rows,
        button: vars.payLink ? { href: vars.payLink, label: `Pay ${vars.shareAmount}` } : null,
        notes: [holdNote],
      }),
    };
  },

  /** Split 'n Pay: the organizer's summary of who pays what. */
  splitOrganizer(order) {
    const vars = {
      ...orderVars(order),
      name: order.shares[0].name,
      shareAmount: money(order.shares[0].amountPaise),
      breakdown: splitBreakdown(order),
      members: order.shares.map((s) => `${s.name} ${money(s.amountPaise)}`).join(', '),
      // The organizer pays in the app: no link (the WhatsApp template keeps its parameter).
      payLink: 'the TurfBuddie app',
    };
    const holdNote =
      `Everyone must pay within ${vars.holdMinutes} minutes (until ${vars.expiresAt}). ` +
      'Your payment is only authorized until everyone has paid; then the booking is confirmed. If not, everyone who paid gets a full refund.';
    return {
      vars,
      whatsapp: {
        template: {
          name: config.notifications.whatsapp.templates.splitOrganizer,
          params: [
            vars.name,
            vars.turfName,
            vars.date,
            vars.timeSlots,
            vars.totalAmount,
            vars.splitCount,
            vars.members,
            vars.shareAmount,
            vars.payLink,
            vars.holdMinutes,
            vars.expiresAt,
          ],
        },
        text:
          `Hi ${vars.name}, your Split 'n Pay booking is waiting for payments. ⏳\n\n` +
          `🏟️ ${vars.turfName}\n📅 ${vars.date}\n⏰ ${vars.timeSlots}\n\n` +
          `💰 ${vars.breakdown}\n👥 ${vars.members}\n👉 Your share: *${vars.shareAmount}*: pay it in ${vars.payLink}.\n\n` +
          `${holdNote}`,
      },
      email: email({
        subjectTemplate: config.notifications.email.subjects.splitOrganizer,
        vars,
        heading: 'Your split booking is waiting for payments',
        greeting: `Hi ${vars.name},`,
        intro: 'We sent each teammate their share and their own Razorpay payment link.',
        rows: [
          ['Venue', vars.turfName],
          ['Date', vars.date],
          ['Time', vars.timeSlots],
          ['Split', vars.breakdown],
          ['Who pays', vars.members],
          ['Your share', vars.shareAmount, true],
        ],
        button: null,
        notes: [holdNote],
      }),
    };
  },

  /** Booking confirmed (FULL paid, or every SPLIT share captured). */
  bookingConfirmed(order, share) {
    const split = order.shares.length > 1;
    const vars = {
      ...orderVars(order),
      name: share.name,
      paidAmount: money(share.amountPaise),
    };
    const rows = [
      ['Venue', vars.turfName],
      ['Game', vars.sportFormat],
      ['Date', vars.date],
      ['Time', vars.timeSlots],
      [split ? 'You paid' : 'Paid', vars.paidAmount, true],
      ...(split ? [['Booking total', vars.totalAmount]] : []),
      ['Booking ID', vars.orderId],
    ];
    return {
      vars,
      whatsapp: {
        template: {
          name: config.notifications.whatsapp.templates.bookingConfirmed,
          params: [
            vars.name,
            vars.turfName,
            vars.date,
            vars.timeSlots,
            vars.paidAmount,
            vars.totalAmount,
            vars.orderId,
          ],
        },
        text:
          `Hi ${vars.name}, your booking at *${vars.turfName}* is confirmed! 🎉\n\n` +
          `📅 ${vars.date}\n⏰ ${vars.timeSlots}\n💰 Paid: ${vars.paidAmount}` +
          (split ? ` (total ${vars.totalAmount})` : '') +
          `\n🆔 Booking ID: ${vars.orderId}\n\nSee you on the field! - TurfBuddie`,
      },
      email: email({
        subjectTemplate: config.notifications.email.subjects.bookingConfirmed,
        vars,
        heading: 'Your booking is confirmed',
        greeting: `Hi ${vars.name},`,
        intro: split
          ? 'Everyone has paid, so your split booking is confirmed.'
          : 'Your payment was received and the slot is yours.',
        rows,
        button: null,
        notes: ['See you on the field!'],
      }),
    };
  },

  /** Cancelled or expired before (or after) confirmation. */
  orderClosed(order, share, { expired }) {
    const statusText = expired ? 'expired' : 'cancelled';
    const captured = share.status === 'captured';
    const refundNote = captured
      ? `Your payment of ${money(share.amountPaise)} is being refunded to the original payment method.`
      : share.uncapturedPaymentIds?.length || share.status === 'authorized'
        ? VOID_NOTE
        : 'No money was taken from you.';
    const vars = { ...orderVars(order), name: share.name, statusText, refundNote };
    const full = order.paymentMode === 'full';
    const why = expired
      ? full
        ? `The payment was not completed within ${vars.holdMinutes} minutes, so the slot was released.`
        : `Not everyone paid within ${vars.holdMinutes} minutes, so the slot was released.`
      : order.cancelReason === 'slot no longer available'
        ? 'Someone else booked the slot after the time to pay ran out.'
        : 'The booking was cancelled and the slot was released.';
    return {
      vars,
      whatsapp: {
        template: {
          name: config.notifications.whatsapp.templates.orderClosed,
          params: [vars.name, vars.turfName, vars.date, vars.timeSlots, statusText, refundNote],
        },
        text:
          `Hi ${vars.name}, the booking at *${vars.turfName}* (${vars.date}, ${vars.timeSlots}) has ${statusText}. ❌\n\n` +
          `${why}\n${refundNote}\n\n- TurfBuddie`,
      },
      email: email({
        subjectTemplate: config.notifications.email.subjects.orderClosed,
        vars,
        heading: `Booking ${statusText}`,
        greeting: `Hi ${vars.name},`,
        intro: why,
        rows: [
          ['Venue', vars.turfName],
          ['Date', vars.date],
          ['Time', vars.timeSlots],
          ['Booking ID', vars.orderId],
        ],
        button: null,
        notes: [refundNote],
      }),
    };
  },

  /**
   * A payment that arrived after the booking was cancelled or had expired: refunded in full
   * (a split share that was only authorized is captured and refunded straight away).
   * Uses the booking cancelled template (same parameters as orderClosed).
   */
  latePayment(order, share) {
    const statusText = order.expiredAt ? 'expired' : 'cancelled';
    const was = order.expiredAt ? 'had expired' : 'was cancelled';
    const refundNote =
      `Your payment of ${money(share.amountPaise)} arrived after that, so it is being ` +
      'refunded in full to the original payment method (5-7 business days).';
    const vars = { ...orderVars(order), name: share.name, statusText, refundNote };
    return {
      vars,
      whatsapp: {
        template: {
          name: config.notifications.whatsapp.templates.orderClosed,
          params: [vars.name, vars.turfName, vars.date, vars.timeSlots, statusText, refundNote],
        },
        text:
          `Hi ${vars.name}, the booking at *${vars.turfName}* (${vars.date}, ${vars.timeSlots}) ${was}.\n\n` +
          `${refundNote}\n\n- TurfBuddie`,
      },
      email: email({
        subjectTemplate: config.notifications.email.subjects.orderClosed,
        vars,
        heading: 'Your payment is being refunded',
        greeting: `Hi ${vars.name},`,
        intro: `The booking ${was} before your payment arrived.`,
        rows: [
          ['Venue', vars.turfName],
          ['Date', vars.date],
          ['Time', vars.timeSlots],
          ['Booking ID', vars.orderId],
        ],
        button: null,
        notes: [refundNote],
      }),
    };
  },

  /**
   * Group booking: one member's own Razorpay Payment Link (WhatsApp text as specified by the
   * product, email "Complete Your Turf Booking Payment").
   */
  groupPaymentLink(order, share) {
    const vars = {
      ...orderVars(order),
      name: share.name,
      groupBookingId: order.splitGroupId,
      shareAmount: money(share.amountPaise),
      payLink: share.paymentLinkUrl ?? '',
    };
    const deadline = `${vars.holdMinutes} Minutes`;
    return {
      vars,
      whatsapp: {
        template: {
          name: config.notifications.whatsapp.templates.groupPayment,
          params: [
            vars.name,
            vars.timeSlots,
            vars.totalAmount,
            vars.shareAmount,
            vars.payLink,
            vars.holdMinutes,
          ],
        },
        text:
          `Hi ${vars.name},\n\n` +
          `Your group is booking a turf for ${vars.timeSlots}.\n\n` +
          `Total Amount: ${vars.totalAmount}\n` +
          `Your Share: ${vars.shareAmount}\n\n` +
          `Complete your payment here:\n${vars.payLink}\n\n` +
          `Payment Deadline: ${deadline}.\n\n` +
          'The booking will be confirmed only when all members complete their payments.\n\n' +
          'Thank you!',
      },
      email: email({
        subjectTemplate: config.notifications.email.subjects.groupPayment,
        vars,
        heading: 'Complete your turf booking payment',
        greeting: `Hi ${vars.name},`,
        intro:
          `Your group is booking a turf for ${vars.timeSlots}. Please pay your share within ` +
          `${vars.holdMinutes} minutes (until ${vars.expiresAt}).`,
        rows: [
          ['Group Booking ID', vars.groupBookingId],
          ['Member', vars.name],
          ['Turf', vars.turfName],
          ['Booking date', vars.date],
          ['Slot', vars.timeSlots],
          ['Total amount', vars.totalAmount],
          ['Your share', vars.shareAmount, true],
          ['Payment deadline', `${deadline} (until ${vars.expiresAt})`],
        ],
        button: vars.payLink ? { href: vars.payLink, label: `Pay ${vars.shareAmount}` } : null,
        notes: [
          'The booking will be confirmed only when all members complete their payments.',
          `If anyone has not paid within ${vars.holdMinutes} minutes, the booking is cancelled and every payment made is refunded automatically.`,
        ],
      }),
    };
  },

  /**
   * Group booking: this member paid, the booking was cancelled and their refund was
   * initiated (refund id known). Only sent to members whose payment was captured.
   */
  groupRefund(order, share) {
    const holdMinutes = config.payments.holdMinutes;
    const late =
      Boolean(share.capturedAt) &&
      new Date(share.capturedAt).getTime() > new Date(order.holdExpiresAt).getTime();
    const reason = order.cancelReason ?? '';
    const why = late
      ? `your payment was received after the ${holdMinutes}-minute payment deadline, when the booking had already been cancelled`
      : reason === 'slot no longer available'
        ? 'the slot was no longer available'
        : reason.startsWith('cancelled by')
          ? 'the booking was cancelled by the organizer'
          : `one or more group members did not complete their payments within ${holdMinutes} minutes`;
    const reasonText = late
      ? `Payment received after the ${holdMinutes}-minute deadline`
      : reason === 'slot no longer available'
        ? 'Slot no longer available'
        : reason.startsWith('cancelled by')
          ? 'Cancelled by the organizer'
          : `One or more members did not pay within ${holdMinutes} minutes`;
    // A booking that was confirmed and then cancelled was not "not confirmed".
    const opening = order.confirmedAt
      ? `Unfortunately, your confirmed group turf booking was cancelled because ${why}.`
      : `Unfortunately, your group turf booking could not be confirmed because ${why}.`;
    const vars = {
      ...orderVars(order),
      name: share.name,
      groupBookingId: order.splitGroupId,
      paidAmount: money(share.amountPaise),
      refundAmount: money(share.refundAmountPaise ?? share.amountPaise),
      refundId: share.refundId ?? 'pending',
      refundStatus: share.refundStatus === 'processed' ? 'Processed' : 'Processing',
      reason: reasonText,
    };
    return {
      vars,
      whatsapp: {
        template: {
          name: config.notifications.whatsapp.templates.groupRefund,
          params: [
            vars.name,
            vars.reason,
            vars.groupBookingId,
            vars.refundAmount,
            vars.refundId,
            vars.refundStatus,
          ],
        },
        text:
          `Hi ${vars.name},\n\n` +
          `${opening}\n\n` +
          'Your booking has been cancelled.\n\n' +
          'Your payment refund has been initiated.\n\n' +
          `Booking ID: ${vars.groupBookingId}\n` +
          `Refund Amount: ${vars.refundAmount}\n` +
          `Razorpay Refund ID: ${vars.refundId}\n\n` +
          `Refund Status: ${vars.refundStatus}\n\n` +
          "The amount will be credited according to your payment provider's refund processing timeline.\n\n" +
          'Thank you for your understanding.',
      },
      email: email({
        subjectTemplate: config.notifications.email.subjects.groupRefund,
        vars,
        heading: 'Your turf booking was cancelled',
        greeting: `Hi ${vars.name},`,
        intro: `${opening} Your booking has been cancelled and your refund has been initiated.`,
        rows: [
          ['Member', vars.name],
          ['Group Booking ID', vars.groupBookingId],
          ['Turf', vars.turfName],
          ['Booking date', vars.date],
          ['Slot', vars.timeSlots],
          ['Total booking amount', vars.totalAmount],
          ['Reason', vars.reason],
          ['You paid', vars.paidAmount],
          ['Refund amount', vars.refundAmount, true],
          ['Razorpay Refund ID', vars.refundId],
          ['Refund status', vars.refundStatus],
        ],
        button: null,
        notes: [
          "The amount will be credited according to your payment provider's refund processing timeline.",
          'Thank you for your understanding.',
        ],
      }),
    };
  },
};
