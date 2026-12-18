/**
 * Turf slot bookings: the customer books a slot the owner published, on a date. See
 * turf-booking.model.js for the lifecycle and turf-slots.js for places and slots.
 *
 * Rules:
 *   - Everything that changes a turf's slot bookings or slots runs in ONE transaction that reads
 *     the turf's lock (`turfBookingLocks/{turfId}`) first and touches it last, so the last place
 *     can't be sold twice and an owner's edit can't slip past a booking in progress.
 *   - Prices come from the slot on the server; nothing the app sends is charged.
 *   - Free slot -> confirmed at once. Paid slot -> awaiting_payment, the place held for
 *     BOOKING_HOLD_MINUTES, payment `payments/{bookingId}` (Razorpay order, auto-capture). Only
 *     Razorpay's signed webhook, or the server asking Razorpay (GET /api/payments/:id, the
 *     payments job), confirms it; the app's word is never used.
 *   - A payment that arrives when the booking can no longer happen is refunded in full
 *     automatically (payments platform), and the customer is told why.
 *   - The customer may cancel a confirmed booking until TURF_BOOKING_CANCEL_CUTOFF_HOURS before
 *     the start (TURF_BOOKING_CANCEL_REFUND_PERCENT of the amount paid is refunded). The owner
 *     can cancel a booking or a whole slot date at any time before it starts: refunded in full.
 *   - After the start the owner marks it completed or no-show; unmarked, it is completed
 *     TURF_BOOKING_AUTO_COMPLETE_HOURS after the end.
 */
import { config } from '#src/config/index.js';
import { runTransaction } from '#src/core/db/transaction.js';
import { BadRequestError, ConflictError, NotFoundError } from '#src/core/errors/index.js';
import { logger } from '#src/core/logger.js';
import { addMinutes, toIst } from '#src/modules/coaching/trial-time.js';
import { matchTurfOption } from '#src/modules/payments/booking-slots.js';
import { fromPaise, toPaise } from '#src/modules/payments/money.js';
import {
  PAYMENT_PURPOSE,
  PAYMENT_STATUS,
  REFUND_STATUS as PAYMENT_REFUND_STATUS,
} from '#src/modules/payments/payment.model.js';
import { paymentService } from '#src/modules/payments/payment.service.js';
import { paymentStatusService } from '#src/modules/payments/payment-status.service.js';
import { paymentsRepository } from '#src/modules/payments/payments.repository.js';
import { registerPurpose } from '#src/modules/payments/purposes.js';
import { refundService } from '#src/modules/payments/refund.service.js';
import { usersRepository } from '#src/modules/users/users.repository.js';

import {
  PAYOUT_STATUS,
  TURF_BOOKING_STATUS as S,
  TURF_CANCELLED_BY,
  TURF_REFUND_STATUS as R,
  UNPAID_CANCEL_REASON,
} from './turf-booking.model.js';
import { turfBookingNotifications } from './turf-booking-notifications.js';
import { bookingState, visibleToPartner } from './turf-booking-states.js';
import { turfBookingsRepository as repo } from './turf-bookings.repository.js';
import {
  dayOf,
  endTime,
  holdsPlace,
  nextDates,
  occurrenceStart,
  placesTaken,
  priceLabel,
  runsOn,
  scheduledOn,
  withMirror,
} from './turf-slots.js';

const round2 = (n) => Math.round(n * 100) / 100;
const iso = (d) => (d instanceof Date ? d.toISOString() : null);
const settings = () => config.turfBookings;

// ---------------------------------------------------------------------------------------------
// Money
// ---------------------------------------------------------------------------------------------

/**
 * A slot's price split, fixed on the booking (₹). Same rules as cart bookings: the platform fee
 * (PLATFORM_FEE_RATE x price) is added to the price; TurfBuddie's commission
 * (OWNER_COMMISSION_RATE x price) comes out of the owner's share. Free slots cost nothing.
 */
export function priceOf(slotPrice) {
  if (!(slotPrice > 0)) {
    return { price: 0, platformFee: 0, amount: 0, commission: 0, ownerShare: 0 };
  }
  const platformFee = round2(slotPrice * config.payments.platformFeeRate);
  const commission = round2(slotPrice * config.payments.ownerCommissionRate);
  return {
    price: slotPrice,
    platformFee,
    amount: round2(slotPrice + platformFee),
    commission,
    ownerShare: round2(slotPrice - commission),
  };
}

const breakdownOf = (b) => ({
  basePaise: toPaise(b.price),
  platformFeePaise: toPaise(b.platformFee),
  commissionPaise: toPaise(b.commission),
  payeeSharePaise: toPaise(b.ownerShare),
  ...(b.ownerId && { payee: { type: 'turf_owner', id: b.ownerId } }),
  refundSplit: 'proportional',
});

/** The payment state of a booking, worked out from its own fields (no extra read). */
function paymentStatusOf(b) {
  if (!(b.amount > 0)) return null;
  if (!b.paymentId) {
    return b.status === S.AWAITING_PAYMENT ? PAYMENT_STATUS.CREATED : PAYMENT_STATUS.EXPIRED;
  }
  if (b.refundStatus === R.REFUNDED) {
    return (b.refundAmount ?? 0) >= b.amount
      ? PAYMENT_STATUS.REFUNDED
      : PAYMENT_STATUS.PARTIALLY_REFUNDED;
  }
  return b.confirmedAt ? PAYMENT_STATUS.FULFILLED : PAYMENT_STATUS.REJECTED;
}

// ---------------------------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------------------------

const cutoffAt = (b) => addMinutes(b.start, -settings().cancelCutoffHours * 60);

function common(b) {
  const end = addMinutes(b.start, b.durationMinutes);
  return {
    id: b.id,
    turf: { id: b.turfId, name: b.turfName },
    slotId: b.slotId,
    court: b.court,
    sport: b.sport,
    format: b.format,
    date: b.date,
    start: iso(b.start),
    end: iso(end),
    time: `${toIst(b.start).time}-${toIst(end).time}`,
    durationMinutes: b.durationMinutes,
    status: b.status,
    price: b.price,
    platformFee: b.platformFee,
    amount: b.amount,
    priceLabel: priceLabel(b.amount),
    refund:
      b.refundStatus && b.refundStatus !== R.NONE
        ? { status: b.refundStatus, amount: b.refundAmount, refundedAt: iso(b.refundedAt) }
        : null,
    cancelled:
      b.status === S.CANCELLED
        ? { by: b.cancelledBy, reason: b.cancelReason, at: iso(b.cancelledAt) }
        : null,
    createdAt: iso(b.createdAt),
  };
}

export const turfBookingViews = {
  customer(b, now = new Date()) {
    const canCancel =
      b.status === S.AWAITING_PAYMENT || (b.status === S.CONFIRMED && now <= cutoffAt(b));
    return {
      ...common(b),
      holdExpiresAt: b.status === S.AWAITING_PAYMENT ? iso(b.holdExpiresAt) : null,
      // The payments platform id to poll (GET /api/payments/:paymentId); null for free slots.
      paymentId: b.amount > 0 ? b.id : null,
      canCancel,
      cancelPolicy:
        b.status === S.CONFIRMED
          ? {
              cutoffAt: iso(cutoffAt(b)),
              refundPercent: b.amount > 0 ? settings().cancelRefundPercent : 0,
            }
          : null,
      state: bookingState(b, 'customer', paymentStatusOf(b)),
    };
  },

  partner(b) {
    return {
      ...common(b),
      customer: { name: b.customerName, phone: b.customerPhone },
      commission: b.commission,
      ownerShare: b.ownerShare,
      payoutStatus: b.payoutStatus,
      paidAt: iso(b.paidAt),
      completed: b.completedAt ? { at: iso(b.completedAt), by: b.completedBy } : null,
      state: bookingState(b, 'partner', paymentStatusOf(b)),
    };
  },
};

// ---------------------------------------------------------------------------------------------
// Loading and checks
// ---------------------------------------------------------------------------------------------

async function loadTurf(turfId, { tx } = {}) {
  const state = await repo.readTurf(turfId, { tx });
  if (!state) throw new NotFoundError('Turf not found');
  return state;
}

const takesBookings = (turf) => turf.active !== false;

/** The turf, when the caller owns it (or is an admin). Others get 404, as if it did not exist. */
export async function partnerTurf(identity, turfId) {
  const state = await loadTurf(turfId);
  if (!identity.isAdmin && state.turf.ownerId !== identity.uid) {
    throw new NotFoundError('Turf not found');
  }
  return state;
}

async function ownBooking(uid, bookingId) {
  const b = await repo.findById(bookingId);
  if (!b || b.userUid !== uid) throw new NotFoundError('Booking not found');
  return b;
}

async function partnerBooking(identity, bookingId) {
  const b = await repo.findById(bookingId);
  if (!b || (!identity.isAdmin && b.ownerId !== identity.uid)) {
    throw new NotFoundError('Booking not found');
  }
  return b;
}

/** The India dates customers can book on, from today. */
const bookableDates = (now) => nextDates(toIst(now).date, settings().windowDays);

function checkDate(date, now) {
  const dates = bookableDates(now);
  if (!dates.includes(date)) {
    throw new BadRequestError(
      `Pick a date from ${dates[0]} to ${dates[dates.length - 1]} (bookings open ${settings().windowDays} days ahead).`,
    );
  }
}

const holdRanOut = (b, now) =>
  b.status === S.AWAITING_PAYMENT && (!b.holdExpiresAt || b.holdExpiresAt <= now);

const changedMeanwhile = () => new ConflictError('This booking was just changed. Please refresh.');

// ---------------------------------------------------------------------------------------------
// Refunds (through the payments platform's refund engine)
// ---------------------------------------------------------------------------------------------

/** The booking's refund fields for a payments-platform refund record. */
function refundFields(refund, b, now = new Date()) {
  const accepted = [PAYMENT_REFUND_STATUS.INITIATED, PAYMENT_REFUND_STATUS.PROCESSED].includes(
    refund.status,
  );
  const status = accepted
    ? R.REFUNDED
    : refund.status === PAYMENT_REFUND_STATUS.FAILED
      ? R.FAILED
      : R.PENDING;
  const amount = fromPaise(refund.amountPaise);
  return {
    refundStatus: status,
    refundAmount: amount,
    refundId: refund.gatewayRefundId ?? refund.refundId,
    refundedAt: accepted ? now : null,
    ...(amount >= b.amount && { payoutStatus: PAYOUT_STATUS.NONE }),
  };
}

const NO_REFUND = Object.freeze({ fields: {}, refundId: null });

/**
 * Records the refund of `rupees` of a paid booking in `tx`, to be sent after the commit. Call
 * it before any write in that transaction (it reads the payment). Without a payment record
 * the refund is marked due for an admin.
 */
async function recordRefund(tx, b, rupees, reason, by) {
  if (!(rupees > 0) || !b.paymentId) return NO_REFUND;
  const payment = await paymentsRepository.findById(b.id, { tx });
  if (!payment) {
    return {
      fields: { refundStatus: R.DUE, refundAmount: rupees, refundId: null, refundedAt: null },
      refundId: null,
      write: null,
    };
  }
  return {
    fields: {
      refundStatus: R.PENDING,
      refundAmount: rupees,
      refundId: null,
      refundedAt: null,
      ...(rupees >= b.amount && { payoutStatus: PAYOUT_STATUS.NONE }),
    },
    // The write happens after every read of the transaction.
    write: () =>
      refundService.request(
        payment,
        { amountPaise: toPaise(rupees), reason: reason.slice(0, 250), initiatedBy: by },
        { tx },
      ),
  };
}

/** After the commit: sends the refund (a crash before this is safe: the payments job sends it). */
async function sendRefund(b, refundId, fields, log) {
  if (!refundId) return fields;
  const sent = await refundService.processRefund(b.id, refundId, { log });
  if (!sent) return fields;
  const latest = refundFields(sent, b);
  if (latest.refundStatus !== fields.refundStatus) await repo.update(b.id, latest);
  return { ...fields, ...latest };
}

const refundText = (fields) =>
  fields.refundStatus === R.REFUNDED
    ? `₹${fields.refundAmount} has been refunded (5-7 business days; instant for UPI where supported).`
    : fields.refundStatus === R.PENDING
      ? `Your refund of ₹${fields.refundAmount} is being processed (5-7 business days).`
      : fields.refundStatus
        ? 'Our team will process your refund.'
        : '';

/**
 * Cancels one booking and records its refund (`rupees`, 0 = none) in one transaction with the
 * turf lock, so a booking can never be cancelled without its refund (or the reverse); its
 * mirror in `Turfs.timeSlots` is removed in the same transaction. Then sends the refund.
 * @param {string[]} from statuses it may still be in (checked again in the transaction)
 * @returns {Promise<{ booking: object, refund: object } | null>} null: changed meanwhile
 */
async function cancelOne(bookingId, { from, fields, rupees = 0, reason, by }, log) {
  const done = await runTransaction(async (tx) => {
    const first = await repo.findById(bookingId, { tx });
    if (!first) return null;
    await repo.readLock(first.turfId, tx);
    const b = await repo.findById(bookingId, { tx });
    if (!from.includes(b.status)) return null;
    const state = await repo.readTurf(b.turfId, { tx });
    const refund = await recordRefund(tx, b, rupees, reason, by);
    // Writes.
    const refundRecord = refund.write ? await refund.write() : null;
    const next = { ...fields, ...refund.fields, holdExpiresAt: null };
    await repo.update(b.id, next, { tx });
    if (state) await repo.saveLegacy(b.turfId, withMirror(state.legacy, { ...b, ...next }), { tx });
    repo.touchLock(b.turfId, tx);
    return { booking: b, refundId: refundRecord?.refundId ?? null, fields: refund.fields };
  });
  if (!done) return null;
  return {
    booking: done.booking,
    refund: await sendRefund(done.booking, done.refundId, done.fields, log),
  };
}

/** Changes a booking's status (and its mirror) under the turf lock. Null: changed meanwhile. */
async function setStatus(bookingId, { from, fields, check }) {
  return runTransaction(async (tx) => {
    const first = await repo.findById(bookingId, { tx });
    if (!first) return null;
    await repo.readLock(first.turfId, tx);
    const b = await repo.findById(bookingId, { tx });
    if (!from.includes(b.status) || (check && !check(b))) return null;
    const state = await repo.readTurf(b.turfId, { tx });
    await repo.update(b.id, fields, { tx });
    if (state)
      await repo.saveLegacy(b.turfId, withMirror(state.legacy, { ...b, ...fields }), { tx });
    repo.touchLock(b.turfId, tx);
    return { ...b, ...fields };
  });
}

// ---------------------------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------------------------

export const turfBookingsService = {
  /**
   * GET /api/turfs/:turfId/availability?date= (public): every slot the turf runs that day with
   * its price and how many places are left. status: available | full | blocked (the owner
   * cancelled that date) | past (already started).
   */
  async availability(turfId, { date, sport } = {}, now = new Date()) {
    checkDate(date, now);
    const state = await loadTurf(turfId);
    const open = takesBookings(state.turf);
    const bookings = await repo.listByTurfAndDate(turfId, date);
    const wanted = (slot) =>
      !sport ||
      !slot.sports.length ||
      slot.sports.some((s) => s.toLowerCase() === sport.toLowerCase());

    const slots = state.slots
      .filter((slot) => scheduledOn(slot, date) && wanted(slot))
      .sort((a, b) => a.court.localeCompare(b.court) || a.start.localeCompare(b.start))
      .map((slot) => {
        const start = occurrenceStart(slot, date);
        const blocked = !open || slot.cancelledDates.includes(date);
        const past = start <= now;
        const booked = placesTaken({ bookings, legacy: state.legacy, turfId }, slot, date, now);
        const spotsLeft = blocked || past ? 0 : Math.max(0, slot.capacity - booked);
        const status = blocked ? 'blocked' : past ? 'past' : spotsLeft === 0 ? 'full' : 'available';
        return {
          slotId: slot.id,
          court: slot.court,
          sports: slot.sports,
          formats: slot.formats,
          start: slot.start,
          end: endTime(slot),
          startsAt: start.toISOString(),
          durationMinutes: slot.durationMinutes,
          ...priceOf(slot.price),
          priceLabel: priceLabel(slot.price),
          capacity: slot.capacity,
          booked: Math.min(booked, slot.capacity),
          spotsLeft,
          full: status === 'full',
          blocked,
          status,
          note: slot.note,
        };
      });
    return {
      turf: { id: turfId, name: state.turf.name, active: open },
      date,
      day: dayOf(date),
      slots,
    };
  },

  /**
   * POST /api/turfs/:turfId/bookings { slotId, date, sport?, format?, idempotencyKey? }.
   * A double tap, a retry or a reopened app (same idempotency key, or the customer's own unpaid
   * hold on the same slot date) returns the same booking and Razorpay order: one customer never
   * holds two places or pays twice.
   * @param {import('#src/middlewares/auth.js').AuthIdentity} identity
   * @returns {Promise<{ booking: object, payment: object | null, created: boolean }>}
   */
  async book(identity, turfId, body, log = logger, now = new Date()) {
    const key = body.idempotencyKey ?? null;
    if (key) {
      const earlier = await repo.findByIdempotencyKey(identity.uid, key);
      if (earlier) return respond(earlier, { key, turfId, body }, log, now);
    }

    checkDate(body.date, now);
    const preview = await loadTurf(turfId);
    const slot = preview.slots.find((s) => s.id === body.slotId && s.active);
    if (!slot) throw new NotFoundError('Slot not found');
    if (!scheduledOn(slot, body.date)) {
      throw new BadRequestError(`This slot is not offered on ${body.date}.`);
    }
    if (occurrenceStart(slot, body.date) <= now) {
      throw new BadRequestError('This slot has already started. Pick a later time.');
    }
    const sport = matchTurfOption(
      body.sport,
      slot.sports.length ? slot.sports : preview.turf.sport,
      'sport',
    );
    const format = matchTurfOption(
      body.format,
      slot.formats.length ? slot.formats : preview.turf.formats,
      'format',
    );

    const user = await usersRepository.findById(identity.uid).catch(() => null);
    const customerName = (user?.name || user?.raw?.fullname || 'Customer').slice(0, 100);
    const customerPhone =
      user?.phoneE164 || user?.phone || user?.raw?.phoneNumber || identity.phoneNumber || null;

    const bookingId = repo.newId();
    const outcome = await runTransaction(async (tx) => {
      await repo.readLock(turfId, tx);
      const state = await loadTurf(turfId, { tx });
      const current = state.slots.find((s) => s.id === slot.id && s.active);
      if (!current) throw new ConflictError('This slot was just changed. Please refresh.');
      if (!takesBookings(state.turf)) {
        throw new ConflictError('This turf is not taking bookings right now.');
      }
      if (!runsOn(current, body.date)) {
        throw new ConflictError('The turf has closed this slot on that date. Pick another time.');
      }
      const bookings = await repo.listByTurfAndDate(turfId, body.date, { tx });
      if (key) {
        const raced = await repo.findByIdempotencyKey(identity.uid, key, { tx });
        if (raced) return { resumed: raced };
      }
      const mine = bookings.filter((b) => b.userUid === identity.uid && b.slotId === current.id);
      const held = mine.find((b) => b.status === S.AWAITING_PAYMENT && !holdRanOut(b, now));
      if (held) return { resumed: held };
      if (mine.some((b) => holdsPlace(b, current.id, body.date, now))) {
        throw new ConflictError('You have already booked this slot.');
      }
      const taken = placesTaken(
        { bookings, legacy: state.legacy, turfId },
        current,
        body.date,
        now,
      );
      if (taken >= current.capacity) {
        throw new ConflictError('This slot is full. Pick another time.');
      }

      const start = occurrenceStart(current, body.date);
      const money = priceOf(current.price);
      const paid = money.amount > 0;
      const holdEnd = addMinutes(now, config.payments.holdMinutes);
      const data = {
        turfId,
        turfName: state.turf.name || 'Turf',
        ownerId: state.turf.ownerId ?? null,
        slotId: current.id,
        court: current.court,
        sport,
        format,
        date: body.date,
        start,
        durationMinutes: current.durationMinutes,
        userUid: identity.uid,
        customerName,
        customerPhone,
        idempotencyKey: key,
        status: paid ? S.AWAITING_PAYMENT : S.CONFIRMED,
        ...money,
        orderId: null,
        paymentId: null,
        paidAt: null,
        // Never held past the start: a payment after that is refunded (slot time passed).
        holdExpiresAt: paid ? (holdEnd < start ? holdEnd : start) : null,
        confirmedAt: paid ? null : now,
        refundStatus: R.NONE,
        refundAmount: null,
        refundId: null,
        refundedAt: null,
        cancelledBy: null,
        cancelReason: null,
        cancelledAt: null,
        completedAt: null,
        completedBy: null,
        payoutStatus: PAYOUT_STATUS.NONE,
      };
      // Writes: the booking, its payment (same id), its mirror in Turfs.timeSlots, the lock.
      await repo.create(bookingId, data, { tx });
      if (paid) {
        await paymentService.prepare(
          {
            purpose: PAYMENT_PURPOSE.TURF_BOOKING,
            referenceId: bookingId,
            userUid: identity.uid,
            amountPaise: toPaise(money.amount),
            breakdown: breakdownOf(data),
            metadata: { turfId, slotId: current.id, date: body.date },
            expiresAt: data.holdExpiresAt,
          },
          { tx, now, id: bookingId },
        );
      }
      await repo.saveLegacy(turfId, withMirror(state.legacy, { id: bookingId, ...data }), { tx });
      repo.touchLock(turfId, tx);
      return { booking: { id: bookingId, ...data } };
    });

    if (outcome.resumed) return respond(outcome.resumed, { key, turfId, body }, log, now);
    const booking = outcome.booking;
    log.info(
      { turfBookingId: booking.id, turfId, slotId: booking.slotId, status: booking.status },
      'Turf slot booked',
    );
    if (booking.status === S.CONFIRMED) {
      await turfBookingNotifications.confirmed(booking, log);
      return { booking: turfBookingViews.customer(booking, now), payment: null, created: true };
    }
    return { ...(await withCheckout(booking, log, now)), created: true };
  },

  async listMine(uid, now = new Date()) {
    return (await repo.listByUser(uid))
      .filter((b) => b.status !== S.EXPIRED)
      .reverse() // latest start first
      .map((b) => turfBookingViews.customer(b, now));
  },

  async getMine(uid, bookingId, now = new Date()) {
    return turfBookingViews.customer(await ownBooking(uid, bookingId), now);
  },

  /**
   * POST /api/turf-bookings/:bookingId/cancel (the customer).
   *
   * Unpaid (Checkout closed or failed): goes through the payment's cancel, which asks Razorpay
   * first, because the money may have gone through while the webhook is on its way. Paid ->
   * the booking is confirmed instead; still authorizing -> 409 (keep polling); Razorpay
   * unreachable -> 502 and nothing changes; nothing paid -> cancelled, the place freed at once.
   *
   * Confirmed: until the cut-off, with TURF_BOOKING_CANCEL_REFUND_PERCENT of the amount paid
   * refunded automatically. After the cut-off: 409.
   */
  async cancelByCustomer(uid, bookingId, log = logger, now = new Date()) {
    const b = await ownBooking(uid, bookingId);
    const base = { status: S.CANCELLED, cancelledBy: TURF_CANCELLED_BY.CUSTOMER, cancelledAt: now };

    if (b.status === S.AWAITING_PAYMENT) {
      if (await paymentsRepository.findById(b.id)) {
        await paymentStatusService.cancelForViewer(b.id, { uid }, { log, now });
      }
      // Normally cancelled (onExpired) or confirmed (paid after all) by now; if the payment hook
      // could not update the booking, it is cancelled here.
      const fresh = await repo.findById(b.id);
      if (fresh?.status === S.AWAITING_PAYMENT) {
        await setStatus(b.id, {
          from: [S.AWAITING_PAYMENT],
          fields: { ...base, cancelReason: UNPAID_CANCEL_REASON, holdExpiresAt: null },
        });
      }
      return this.getMine(uid, bookingId, now);
    }
    if (b.status !== S.CONFIRMED) {
      throw new ConflictError(
        `This booking is ${b.status.replace('_', ' ')} and cannot be cancelled.`,
      );
    }
    if (now > cutoffAt(b)) {
      throw new ConflictError(
        `Bookings can be cancelled up to ${settings().cancelCutoffHours} hours before the start.`,
      );
    }
    const rupees = b.paymentId ? round2((b.amount * settings().cancelRefundPercent) / 100) : 0;
    const done = await cancelOne(
      b.id,
      {
        from: [S.CONFIRMED],
        fields: { ...base, cancelReason: 'Cancelled by customer' },
        rupees,
        reason: 'Turf booking cancelled by the customer',
        by: uid,
      },
      log,
    );
    if (!done) throw changedMeanwhile();
    log.info({ turfBookingId: b.id, refund: rupees }, 'Turf booking cancelled by the customer');
    return this.getMine(uid, bookingId, now);
  },

  // ------------------------------------------------------------------ partner

  /**
   * GET /api/partners/me/turfs/:turfId/bookings?date=|from=&to=&status= (owner / admin).
   * Never lists unpaid holds, expired ones, or holds whose late payment was refunded.
   */
  async listForPartner(identity, turfId, query = {}, now = new Date()) {
    const state = await partnerTurf(identity, turfId);
    const all = query.date
      ? await repo.listByTurfAndDate(turfId, query.date)
      : (await repo.listByTurf(turfId)).filter(
          (b) => (!query.from || b.date >= query.from) && (!query.to || b.date <= query.to),
        );
    const visible = all.filter(visibleToPartner);
    const listed = query.status ? visible.filter((b) => b.status === query.status) : visible;

    const count = (status) => visible.filter((b) => b.status === status).length;
    const played = visible.filter((b) => b.status !== S.CANCELLED);
    const sum = (list, field) => round2(list.reduce((t, b) => t + (b[field] ?? 0), 0));
    return {
      turf: { id: turfId, name: state.turf.name },
      range: query.date ? { date: query.date } : { from: query.from ?? null, to: query.to ?? null },
      summary: {
        total: visible.length,
        upcoming: played.filter((b) => b.status === S.CONFIRMED && b.start > now).length,
        confirmed: count(S.CONFIRMED),
        completed: count(S.COMPLETED),
        noShow: count(S.NO_SHOW),
        cancelled: count(S.CANCELLED),
        free: played.filter((b) => !(b.amount > 0)).length,
        refundsInProgress: visible.filter((b) => b.refundStatus === R.PENDING).length,
        refundsNeedingAttention: visible.filter((b) => [R.FAILED, R.DUE].includes(b.refundStatus))
          .length,
        collectedOnline: sum(played, 'amount'),
        ownerShare: sum(played, 'ownerShare'),
        payoutPending: sum(
          played.filter((b) => b.payoutStatus === PAYOUT_STATUS.NOT_PAID),
          'ownerShare',
        ),
      },
      bookings: listed.map((b) => turfBookingViews.partner(b)),
    };
  },

  /** POST /api/partners/me/bookings/:bookingId/outcome { outcome: completed | no_show } */
  async markOutcome(identity, bookingId, outcome, now = new Date()) {
    const b = await partnerBooking(identity, bookingId);
    if (b.status !== S.CONFIRMED) {
      throw new ConflictError(`This booking is ${b.status.replace('_', ' ')}.`);
    }
    if (b.start > now) throw new ConflictError('You can mark the booking once it has started.');
    const saved = await setStatus(b.id, {
      from: [S.CONFIRMED],
      fields: {
        status: outcome,
        completedAt: now,
        completedBy: identity.isAdmin ? 'admin' : 'owner',
      },
    });
    if (!saved) throw changedMeanwhile();
    return turfBookingViews.partner(saved);
  },

  /**
   * POST /api/partners/me/bookings/:bookingId/cancel { reason } (owner / admin): a confirmed
   * booking that has not started. Whatever was paid online is refunded in full.
   */
  async cancelByPartner(identity, bookingId, { reason }, log = logger, now = new Date()) {
    const b = await partnerBooking(identity, bookingId);
    if (b.status !== S.CONFIRMED || b.start <= now) {
      throw new ConflictError('Only confirmed bookings that have not started can be cancelled.');
    }
    const done = await cancelOne(
      b.id,
      {
        from: [S.CONFIRMED],
        fields: {
          status: S.CANCELLED,
          cancelledBy: identity.isAdmin ? TURF_CANCELLED_BY.ADMIN : TURF_CANCELLED_BY.OWNER,
          cancelReason: reason,
          cancelledAt: now,
        },
        rupees: b.paymentId ? b.amount : 0,
        reason: `Turf booking cancelled by the turf: ${reason}`,
        by: identity.uid,
      },
      log,
    );
    if (!done) throw changedMeanwhile();
    await turfBookingNotifications.cancelled(
      done.booking,
      [`The turf cancelled your booking (${reason}).`, refundText(done.refund)]
        .filter(Boolean)
        .join(' '),
      log,
    );
    return turfBookingViews.partner(await repo.findById(b.id));
  },

  /**
   * After the owner closed a slot date (slot.cancelledDates, written under the lock first so no
   * new booking can start): cancels every booking on it, each in its own transaction so a
   * payment completing meanwhile is seen and refunded, never overwritten. Paid bookings are
   * refunded in full; unpaid holds have their payment closed (a payment that still arrives is
   * refunded). Each customer is told on WhatsApp.
   * @param {'owner' | 'admin'} by
   */
  async cancelOccurrence(
    turfId,
    slot,
    date,
    { reason, by, byUid },
    log = logger,
    now = new Date(),
  ) {
    const affected = (await repo.listByTurfAndDate(turfId, date)).filter(
      (b) => b.slotId === slot.id && [S.CONFIRMED, S.AWAITING_PAYMENT].includes(b.status),
    );
    const results = [];
    for (const { id } of affected) {
      const current = await repo.findById(id);
      const paid = current.status === S.CONFIRMED && Boolean(current.paymentId);
      const done = await cancelOne(
        id,
        {
          from: [S.CONFIRMED, S.AWAITING_PAYMENT],
          fields: {
            status: S.CANCELLED,
            cancelledBy: by === 'admin' ? TURF_CANCELLED_BY.ADMIN : TURF_CANCELLED_BY.OWNER,
            cancelReason: reason,
            cancelledAt: now,
          },
          rupees: paid ? current.amount : 0,
          reason: `Turf slot date cancelled: ${reason}`,
          by: byUid ?? by,
        },
        log,
      );
      if (!done) continue;
      if (done.booking.status === S.AWAITING_PAYMENT) {
        await paymentService.expire(id, { log, now });
      }
      // Holds too: that customer may be paying right now (a payment still arriving is refunded).
      await turfBookingNotifications.cancelled(
        done.booking,
        [`The turf can't host this slot that day (${reason}).`, refundText(done.refund)]
          .filter(Boolean)
          .join(' '),
        log,
      );
      results.push({
        id,
        was: done.booking.status,
        refund: done.refund.refundStatus
          ? { status: done.refund.refundStatus, amount: done.refund.refundAmount }
          : null,
      });
    }
    log.info(
      { turfId, slotId: slot.id, date, cancelled: results.length },
      'Turf slot date cancelled',
    );
    return results;
  },

  // ------------------------------------------------------------------ jobs

  /**
   * npm run turf:jobs (every ~5 minutes): marks unpaid bookings whose hold ran out expired
   * (their place is already free: holds stop counting at holdExpiresAt) and completes bookings
   * nobody marked TURF_BOOKING_AUTO_COMPLETE_HOURS after their end. Payments still being
   * captured, missed webhooks and refunds are the payments job's (npm run payments:jobs).
   */
  async runDueJobs({ now = new Date(), log = logger } = {}) {
    let expired = 0;
    for (const b of await repo.listByStatus(S.AWAITING_PAYMENT)) {
      if (!holdRanOut(b, now)) continue;
      const done = await setStatus(b.id, {
        from: [S.AWAITING_PAYMENT],
        check: (fresh) => holdRanOut(fresh, now),
        fields: { status: S.EXPIRED, holdExpiresAt: null },
      });
      if (done) expired += 1;
    }
    let completed = 0;
    const hours = settings().autoCompleteHours;
    if (hours > 0) {
      for (const b of await repo.listByStatus(S.CONFIRMED)) {
        const end = addMinutes(b.start, b.durationMinutes);
        if (addMinutes(end, hours * 60) > now) continue;
        const done = await setStatus(b.id, {
          from: [S.CONFIRMED],
          fields: { status: S.COMPLETED, completedAt: now, completedBy: 'system' },
        });
        if (done) completed += 1;
      }
    }
    if (expired || completed) log.info({ expired, completed }, 'Turf booking jobs');
    return { expired, completed };
  },
};

/** The booking an idempotent retry finds, with its checkout when it is still being paid. */
async function respond(b, { key, turfId, body }, log, now) {
  if (key && (b.turfId !== turfId || b.slotId !== body.slotId || b.date !== body.date)) {
    throw new ConflictError('This idempotency key was already used for another booking.');
  }
  if (b.status !== S.AWAITING_PAYMENT || holdRanOut(b, now)) {
    return { booking: turfBookingViews.customer(b, now), payment: null, created: false };
  }
  const payment = await paymentsRepository.findById(b.id);
  if (payment?.status !== PAYMENT_STATUS.CREATED) {
    throw new ConflictError(
      'Your booking for this slot is being completed. Check it in My bookings.',
    );
  }
  return { ...(await withCheckout(b, log, now)), created: false };
}

/**
 * Opens (or re-reads) the Razorpay order of an unpaid booking. A gateway failure marks the
 * payment failed, the booking expired (onExpired frees the place) and throws 502.
 */
async function withCheckout(b, log, now) {
  const checkout = await paymentService.openCheckout(b.id, { log });
  const orderId = checkout.checkout?.orderId ?? null;
  if (orderId && orderId !== b.orderId) await repo.update(b.id, { orderId });
  return {
    booking: turfBookingViews.customer({ ...b, orderId }, now),
    payment: {
      paymentId: checkout.paymentId, // poll GET /api/payments/:paymentId after Checkout
      orderId,
      amount: checkout.amountPaise, // paise
      currency: checkout.currency,
      keyId: checkout.checkout?.keyId,
      holdExpiresAt: iso(b.holdExpiresAt),
      checkout,
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Payments platform: purpose turf_booking (payment id = booking id)
//
//   fulfil          in the capture transaction (with the turf lock): confirms the booking when
//                   it can still happen; otherwise the booking is cancelled with a pending
//                   refund and the platform refunds the payment in full. A payment after the
//                   hold ran out is accepted only if the slot still runs and has a place.
//   onFulfilled     WhatsApp: booked (customer, owner, team)
//   onRejected      WhatsApp: refunded and why; marks the booking when the platform rejected
//                   the payment before fulfil ran (amount mismatch)
//   onExpired       never paid -> expired; Checkout cancelled -> cancelled; place freed
//   onRefundUpdated keeps the booking's refund fields in step (pending -> refunded / failed)
//   getResult       { turfBookingId, status } for GET /api/payments/:id
// ---------------------------------------------------------------------------------------------

/** Why a paid booking is refunded instead of confirmed (stored reason -> customer message). */
export const TURF_REJECT_REASONS = Object.freeze({
  'Booking cancelled': 'the booking was cancelled before the payment arrived',
  'Slot time passed': 'the slot had already started when the payment arrived',
  'Turf not taking bookings': 'the turf is not taking bookings right now',
  'Date cancelled by the turf': 'the turf closed this slot on that date',
  'Slot no longer offered': 'the turf no longer offers this slot',
  'Slot no longer available': 'the slot was booked by someone else while you were paying',
  'Paid amount does not match the order': 'the amount paid did not match the booking',
});

const rejectMessage = (reason) =>
  TURF_REJECT_REASONS[reason] ?? 'the booking could not be completed';

/** Why this booking can no longer be confirmed by a payment (null: it can). */
export function rejectReason(b, state, bookings, now) {
  if (![S.AWAITING_PAYMENT, S.EXPIRED].includes(b.status)) return 'Booking cancelled';
  if (b.start <= now) return 'Slot time passed';
  if (!state || !takesBookings(state.turf)) return 'Turf not taking bookings';
  const slot = state.slots.find((s) => s.id === b.slotId);
  if (slot?.cancelledDates.includes(b.date)) return 'Date cancelled by the turf';
  // While its own hold runs, the place is guaranteed. After that the payment is a new booking:
  // the slot must still run then and have a place left.
  if (b.status === S.AWAITING_PAYMENT && !holdRanOut(b, now)) return null;
  if (
    !slot ||
    !runsOn(slot, b.date) ||
    occurrenceStart(slot, b.date).getTime() !== b.start.getTime()
  ) {
    return 'Slot no longer offered';
  }
  const taken = placesTaken(
    { bookings, legacy: state.legacy, turfId: b.turfId },
    slot,
    b.date,
    now,
    b.id,
  );
  return taken >= slot.capacity ? 'Slot no longer available' : null;
}

async function fulfil(payment, { tx, gatewayPayment, now }) {
  // Reads first (Firestore transactions).
  const first = await repo.findById(payment.referenceId, { tx });
  if (!first) return { reject: 'Booking cancelled' };
  await repo.readLock(first.turfId, tx);
  const b = await repo.findById(first.id, { tx });
  if (b.paymentId) return { ok: true, result: { turfBookingId: b.id, status: b.status } };
  const state = await repo.readTurf(b.turfId, { tx });
  const bookings = await repo.listByTurfAndDate(b.turfId, b.date, { tx });

  const reason = rejectReason(b, state, bookings, now);
  const paid = { paymentId: gatewayPayment.id, paidAt: now, holdExpiresAt: null };
  const fields = reason
    ? {
        ...paid,
        status: S.CANCELLED,
        cancelledAt: b.cancelledAt ?? now,
        cancelledBy: b.cancelledBy ?? TURF_CANCELLED_BY.SYSTEM,
        // A booking cancelled before the payment keeps the reason it was cancelled for.
        cancelReason: b.cancelReason ?? rejectMessage(reason),
        refundStatus: R.PENDING,
        refundAmount: b.amount,
      }
    : { ...paid, status: S.CONFIRMED, confirmedAt: now, payoutStatus: PAYOUT_STATUS.NOT_PAID };
  await repo.update(b.id, fields, { tx });
  if (state) await repo.saveLegacy(b.turfId, withMirror(state.legacy, { ...b, ...fields }), { tx });
  repo.touchLock(b.turfId, tx);
  return reason
    ? { reject: reason }
    : { ok: true, result: { turfBookingId: b.id, status: S.CONFIRMED } };
}

async function onRejected(payment, reason, log = logger) {
  let b = await repo.findById(payment.referenceId);
  if (!b) return;
  if (!b.paymentId) {
    // Rejected by the platform itself (amount mismatch), so fulfil() never ran: the booking
    // must still show the refund, whose progress is read from the payment.
    const fresh = (await paymentsRepository.findById(payment.id)) ?? payment;
    const refund = fresh.refunds.find((r) => r.gatewayPaymentId === fresh.gatewayPaymentId);
    const now = new Date();
    const fields = {
      paymentId: payment.gatewayPaymentId,
      paidAt: payment.paidAt ? new Date(payment.paidAt) : now,
      holdExpiresAt: null,
      status: S.CANCELLED,
      cancelledAt: b.cancelledAt ?? now,
      cancelledBy: b.cancelledBy ?? TURF_CANCELLED_BY.SYSTEM,
      cancelReason: b.cancelReason ?? rejectMessage(reason),
      ...(refund ? refundFields(refund, b) : { refundStatus: R.PENDING, refundAmount: b.amount }),
    };
    b = (await setStatus(b.id, { from: [b.status], fields })) ?? { ...b, ...fields };
  }
  await turfBookingNotifications.cancelled(
    b,
    `Your payment of ₹${b.refundAmount ?? b.amount} is being refunded (5-7 business days) because ${rejectMessage(reason)}.`,
    log,
  );
}

registerPurpose(PAYMENT_PURPOSE.TURF_BOOKING, {
  fulfil,

  async onFulfilled(payment, _result, log) {
    const b = await repo.findById(payment.referenceId);
    if (b) await turfBookingNotifications.confirmed(b, log);
  },

  onRejected,

  /** Never paid (or Checkout was cancelled): the held place is released. */
  async onExpired(payment) {
    const cancelled = Boolean(payment.cancelledAt);
    await setStatus(payment.referenceId, {
      from: [S.AWAITING_PAYMENT],
      fields: cancelled
        ? {
            status: S.CANCELLED,
            cancelledBy: TURF_CANCELLED_BY.CUSTOMER,
            cancelReason: UNPAID_CANCEL_REASON,
            cancelledAt: new Date(payment.cancelledAt),
            holdExpiresAt: null,
          }
        : { status: S.EXPIRED, holdExpiresAt: null },
    });
  },

  /** Keeps the booking's refund fields in step with the refund engine. */
  async onRefundUpdated(payment, refund) {
    // Only refunds of the booking's own payment (not of an extra payment on the same order).
    if (refund.gatewayPaymentId !== payment.gatewayPaymentId) return;
    const b = await repo.findById(payment.referenceId);
    if (!b?.paymentId) return; // not marked paid yet: onRejected records it
    const fields = refundFields(refund, b);
    // Never move an accepted refund back (e.g. an older failed attempt reported late).
    if (b.refundStatus === R.REFUNDED && fields.refundStatus !== R.REFUNDED) return;
    await repo.update(b.id, fields);
  },

  async getResult(payment) {
    const b = await repo.findById(payment.referenceId);
    return { turfBookingId: payment.referenceId, status: b?.status ?? null };
  },
});
