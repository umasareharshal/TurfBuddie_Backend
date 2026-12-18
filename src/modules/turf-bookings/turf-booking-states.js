/**
 * What the Customer App and the Partner App show for each turf slot booking state. One table,
 * used by the booking views (each booking carries its `state`) and served as-is by
 * GET /api/turf-bookings/states so both apps render the same words.
 *
 * tone: neutral | info | success | warning | danger (map to the app's badge colours).
 * Partner `visible: false`: the owner never sees the booking (an unpaid hold is not a booking).
 */
import { PAYMENT_STATUS } from '#src/modules/payments/payment.model.js';

import {
  PLAYED_STATUSES,
  TURF_BOOKING_STATUS as S,
  TURF_REFUND_STATUS as R,
} from './turf-booking.model.js';

const badge = (label, tone, hint = null) => ({ label, tone, hint });

export const BOOKING_STATES = Object.freeze({
  [S.AWAITING_PAYMENT]: {
    customer: badge('Awaiting payment', 'warning', 'Complete the payment before the hold ends.'),
    partner: { ...badge('Hidden', 'neutral'), visible: false },
  },
  [S.CONFIRMED]: {
    customer: badge('Booked', 'success'),
    partner: { ...badge('Confirmed', 'success'), visible: true },
  },
  [S.RESCHEDULE_PROPOSED]: {
    customer: badge('New time proposed', 'info', 'Accept the new time or cancel.'),
    partner: { ...badge('Waiting for customer', 'info'), visible: true },
  },
  [S.COMPLETED]: {
    customer: badge('Played', 'neutral'),
    partner: { ...badge('Completed', 'neutral'), visible: true },
  },
  [S.NO_SHOW]: {
    customer: badge('Missed', 'danger'),
    partner: { ...badge('No-show', 'danger'), visible: true },
  },
  [S.CANCELLED]: {
    customer: badge('Cancelled', 'danger'),
    partner: { ...badge('Cancelled', 'danger'), visible: true },
  },
  [S.EXPIRED]: {
    customer: badge('Not completed', 'neutral', 'The payment was not made in time.'),
    partner: { ...badge('Hidden', 'neutral'), visible: false },
  },
});

export const PAYMENT_STATES = Object.freeze({
  none: { customer: badge('Free', 'neutral'), partner: badge('Free booking', 'neutral') },
  [PAYMENT_STATUS.CREATED]: {
    customer: badge('Waiting for payment', 'warning'),
    partner: badge('Not paid yet', 'neutral'),
  },
  [PAYMENT_STATUS.FULFILLED]: {
    customer: badge('Paid', 'success'),
    partner: badge('Paid online', 'success'),
  },
  [PAYMENT_STATUS.REJECTED]: {
    customer: badge('Paid, being refunded', 'warning'),
    partner: badge('Refunded (booking failed)', 'neutral'),
  },
  [PAYMENT_STATUS.PARTIALLY_REFUNDED]: {
    customer: badge('Partly refunded', 'info'),
    partner: badge('Partly refunded', 'info'),
  },
  [PAYMENT_STATUS.REFUNDED]: {
    customer: badge('Refunded', 'neutral'),
    partner: badge('Refunded', 'neutral'),
  },
  [PAYMENT_STATUS.EXPIRED]: {
    customer: badge('Not paid', 'neutral'),
    partner: badge('Not paid', 'neutral'),
  },
  [PAYMENT_STATUS.FAILED]: {
    customer: badge('Payment could not start', 'danger'),
    partner: badge('Not paid', 'neutral'),
  },
});

export const REFUND_STATES = Object.freeze({
  [R.NONE]: { customer: null, partner: null },
  [R.PENDING]: {
    customer: badge('Refund in progress', 'info', 'Usually 5-7 business days; instant for UPI.'),
    partner: badge('Refund in progress', 'info'),
  },
  [R.REFUNDED]: {
    customer: badge('Refunded', 'success'),
    partner: badge('Refunded', 'neutral'),
  },
  [R.DUE]: {
    customer: badge('Refund due', 'warning', 'Our team will process your refund.'),
    partner: badge('Refund due (TurfBuddie)', 'warning'),
  },
  [R.FAILED]: {
    customer: badge('Refund delayed', 'danger', 'Our team will contact you.'),
    partner: badge('Refund failed (TurfBuddie handles it)', 'danger'),
  },
});

/** The payment state key of a booking: "none" for free bookings, else the payment's status. */
const paymentKey = (booking, paymentStatus) =>
  booking.price > 0 ? (paymentStatus ?? PAYMENT_STATUS.CREATED) : 'none';

/**
 * The badges a booking shows in one app.
 * @param {object} booking
 * @param {'customer' | 'partner'} app
 * @param {string | null} [paymentStatus] payments/{id}.status when known
 */
export function bookingState(booking, app, paymentStatus = null) {
  const status = BOOKING_STATES[booking.status] ?? BOOKING_STATES[S.CANCELLED];
  const refund = REFUND_STATES[booking.refundStatus ?? R.NONE]?.[app] ?? null;
  const payment = PAYMENT_STATES[paymentKey(booking, paymentStatus)]?.[app] ?? null;
  return { status: status[app], payment, refund };
}

/**
 * Whether the owner sees this booking: played, or cancelled after it was confirmed. Unpaid
 * holds, expired ones and holds whose late payment was refunded never were bookings.
 */
export function visibleToPartner(booking) {
  if (PLAYED_STATUSES.includes(booking.status)) return true;
  return booking.status === S.CANCELLED && Boolean(booking.confirmedAt);
}

/** GET /api/turf-bookings/states */
export const STATE_TABLE = Object.freeze({
  booking: BOOKING_STATES,
  payment: PAYMENT_STATES,
  refund: REFUND_STATES,
});
