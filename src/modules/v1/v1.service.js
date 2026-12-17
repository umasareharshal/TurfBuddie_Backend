/**
 * v1 partner API (HelloTick WhatsApp bot). Response shapes match the old Next.js routes.
 * Fixes: offline bookings count as booked, expired holds count as free, both slot label
 * formats are matched, bookings are transactional and stored with the web app's label,
 * "today" is the date in India, owners must prove their phone number.
 */
import { randomInt } from 'node:crypto';

import { Timestamp } from 'firebase-admin/firestore';

import { config } from '#src/config/index.js';
import { runTransaction } from '#src/core/db/transaction.js';
import { BadRequestError, ForbiddenError, NotFoundError } from '#src/core/errors/index.js';
import { inferSlotDate, isOnSlotDate, toSlotDate } from '#src/modules/bookings/booking-date.js';
import {
  BOOKING_STATUS,
  PAYOUT_STATUS,
  isActiveBlocking,
  isHoldActive,
  normalizeBooking,
} from '#src/modules/bookings/booking.model.js';
import { bookingsRepository } from '#src/modules/bookings/bookings.repository.js';
import { turfsRepository } from '#src/modules/turfs/turfs.repository.js';
import { lastTenDigits, toE164India } from '#src/modules/users/phone.js';

import { UnprocessableError } from './v1-http.js';
import { resolveOwner } from './v1-owner.js';
import {
  bookingMatchesSlot,
  dateLabel,
  findSlotById,
  findSlotByTime,
  slotStates,
  todayInIndia,
} from './v1-slots.js';

const DEFAULT_PRICE = 800;
const COMMISSION_RATE = 0.05;
const round2 = (n) => Math.round(n * 100) / 100;
const asList = (v) => (Array.isArray(v) ? v : v ? [v] : []);

function assertVenueInScope(scope, venueId) {
  if (scope.venueId && scope.venueId !== venueId) {
    throw new ForbiddenError('This API key is not valid for this venue.');
  }
}

const paymentStatus = (b) =>
  b.status === BOOKING_STATUS.CONFIRMED || b.status === BOOKING_STATUS.BOOKED_OFFLINE
    ? 'paid'
    : 'pending';

const customerOf = (b) => ({
  customer: b.customerName || b.userDetails?.name || 'Player',
  phone: b.customerPhone || b.userDetails?.phone || '',
});

/** A day's real bookings (not blocks) of the owner's turf, for dashboard and report. */
async function ownerDay(turfId, date) {
  const bookings = await bookingsRepository.listByTurfAndDate(turfId, date);
  const real = bookings.filter((b) => isActiveBlocking(b) && b.status !== BOOKING_STATUS.BLOCKED);
  const rows = real.map((b) => ({
    ref_code: b.refCode || b.transactionId || '',
    ...customerOf(b),
    time: b.timeSlot || '',
    price: b.price || 0,
    payment_status: paymentStatus(b),
  }));
  const revenue = (filter) => rows.filter(filter).reduce((sum, r) => sum + r.price, 0);
  return {
    bookings,
    rows,
    totals: {
      total: revenue(() => true),
      paid: revenue((r) => r.payment_status === 'paid'),
      pending: revenue((r) => r.payment_status === 'pending'),
    },
  };
}

/** Secure booking reference, e.g. TB-2305-4821, not already used on the turf. */
export function newRefCode(now, taken) {
  const ddmm = `${String(now.getUTCDate()).padStart(2, '0')}${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
  for (let i = 0; i < 20; i += 1) {
    const code = `TB-${ddmm}-${randomInt(1000, 10000)}`;
    if (!taken.has(code)) return code;
  }
  throw new Error('Could not generate a unique booking reference');
}

export const v1Service = {
  /** GET /venues */
  async venues({ city, search }, scope) {
    let turfs = await turfsRepository.list({ activeOnly: true });
    if (scope.venueId) turfs = turfs.filter((t) => t.id === scope.venueId);
    let venues = turfs.map((t) => ({
      id: t.id,
      name: t.raw.name || '',
      sport: asList(t.raw.sport).join(', '),
      city: t.city || t.raw.address?.split(',').slice(-2, -1)[0]?.trim() || 'Nagpur',
      address: t.raw.address || '',
      price: t.price || 0,
      rating: t.rating || 0,
    }));
    if (city) venues = venues.filter((v) => v.city.toLowerCase().includes(city.toLowerCase()));
    if (search) {
      const q = search.toLowerCase();
      venues = venues.filter(
        (v) => v.name.toLowerCase().includes(q) || v.address.toLowerCase().includes(q),
      );
    }
    return { venues, total: venues.length };
  },

  /** GET /venues/:venueId/slots */
  async venueSlots(venueId, date = todayInIndia(), scope) {
    assertVenueInScope(scope, venueId);
    const turf = await turfsRepository.findById(venueId);
    if (!turf) throw new NotFoundError('Venue not found');
    const bookings = await bookingsRepository.listByTurfAndDate(venueId, date);
    return {
      venue: {
        id: venueId,
        name: turf.raw.name || '',
        sport: asList(turf.raw.sport).join(', '),
        address: turf.raw.address || '',
      },
      date,
      date_label: dateLabel(date),
      slots: slotStates(bookings).map(({ slot, status }) => ({
        id: slot.id,
        time: slot.time,
        start: slot.start,
        end: slot.end,
        price: turf.price || DEFAULT_PRICE,
        status,
      })),
    };
  },

  /**
   * POST /venues/:venueId/book. Creates an unpaid ("pending") booking held for 30 minutes.
   * @returns {{ conflict: true, slot } | { booking }}
   */
  async book(venueId, { slot_id, customer_name, customer_phone, date }, scope, now = new Date()) {
    assertVenueInScope(scope, venueId);
    const slot = findSlotById(slot_id);
    if (!slot) throw new NotFoundError('Slot not found');
    if (date < todayInIndia(now)) throw new BadRequestError('Cannot book a date in the past');
    const turf = await turfsRepository.findById(venueId);
    if (!turf) throw new NotFoundError('Venue not found');

    const slotDate = toSlotDate(date);
    const price = turf.price || DEFAULT_PRICE;
    const phone = toE164India(customer_phone) ?? customer_phone;
    const holdExpiresAt = new Date(now.getTime() + config.v1.bookingHoldMinutes * 60_000);

    const result = await runTransaction(async (tx) => {
      const all = await bookingsRepository.listByTurf(venueId, { tx });
      const taken = all.some(
        (b) =>
          isOnSlotDate(b.monthSlot, slotDate) &&
          bookingMatchesSlot(b, slot) &&
          isActiveBlocking(b, now),
      );
      if (taken) return { conflict: true };

      const refCode = newRefCode(now, new Set(all.map((b) => b.refCode).filter(Boolean)));
      const paymentLink = `pay.turfbuddie.com/${refCode}`; // placeholder until real payment links (phase 5)
      await bookingsRepository.append(
        venueId,
        [
          {
            turfId: venueId,
            timeSlot: slot.label,
            daySlot: slotDate.daySlot,
            monthSlot: slotDate.monthSlot,
            userUid: `whatsapp_${lastTenDigits(phone) || String(customer_phone).replace(/\D/g, '')}`,
            status: BOOKING_STATUS.PENDING,
            paid: PAYOUT_STATUS.NOT_PAID,
            price,
            transactionId: refCode,
            commission: round2(price * COMMISSION_RATE),
            payout: round2(price * (1 - COMMISSION_RATE)),
            bookingDate: Timestamp.fromDate(now),
            holdExpiresAt: holdExpiresAt.toISOString(),
            customerName: customer_name,
            customerPhone: phone,
            refCode,
            paymentLink,
            source: 'whatsapp',
          },
        ],
        { tx },
      );
      return { refCode, paymentLink };
    });

    if (result.conflict) return { conflict: true, slot: slot.time };
    return {
      booking: {
        ref_code: result.refCode,
        venue: turf.raw.name || '',
        date,
        date_label: dateLabel(date, now),
        time: `${slot.start} – ${slot.end}`,
        time_label: slot.time,
        sport: asList(turf.raw.sport).join(', '),
        price,
        payment_link: result.paymentLink,
        payment_status: 'pending',
        hold_expires_at: holdExpiresAt.toISOString(),
        customer_name,
        customer_phone: phone,
      },
    };
  },

  /** GET /player/bookings?phone= : a WhatsApp customer's bookings, newest play date first. */
  async playerBookings(phone, scope, now = new Date()) {
    const ten = lastTenDigits(phone);
    if (!ten) throw new BadRequestError('phone must be a valid phone number');
    const bookings = await bookingsRepository.listAll({
      turfIds: scope.venueId ? [scope.venueId] : null,
    });
    return bookings
      .filter(
        (b) =>
          lastTenDigits(b.customerPhone) === ten ||
          b.userUid === `whatsapp_${ten}` ||
          b.userUid === `whatsapp_91${ten}`,
      )
      .map((b) => {
        let payment = paymentStatus(b);
        if (b.status === BOOKING_STATUS.CANCELLED) payment = 'cancelled';
        else if (!isHoldActive(b, now)) payment = 'expired';
        const playDate = inferSlotDate(b.monthSlot, b.bookingDate);
        return {
          ref_code: b.refCode || b.transactionId || '',
          venue: b.turfName || '',
          date: playDate ? playDate.toISOString().slice(0, 10) : '',
          time: b.timeSlot || '',
          price: b.price || 0,
          payment_status: payment,
          payment_link: b.paymentLink || '',
        };
      })
      .sort((a, b) => b.date.localeCompare(a.date));
  },

  /** POST /owner/verify-email */
  async verifyOwner(input, scope) {
    const owner = await resolveOwner({ ...input, scopeVenueId: scope.venueId });
    return { name: owner.ownerName, venue_id: owner.turf.id, venue: owner.turf.raw.name || '' };
  },

  /** GET /owner/dashboard */
  async ownerDashboard(input, date = todayInIndia(), scope) {
    const { turf } = await resolveOwner({ ...input, scopeVenueId: scope.venueId });
    const day = await ownerDay(turf.id, date);
    const paidCount = day.rows.filter((r) => r.payment_status === 'paid').length;
    return {
      venue: turf.raw.name || '',
      date,
      date_label: dateLabel(date),
      summary: {
        total_bookings: day.rows.length,
        total_revenue: day.totals.total,
        pending_payments: day.rows.length - paidCount,
        paid_payments: paidCount,
      },
      bookings: day.rows,
      slots_overview: slotStates(day.bookings).map(({ slot, status }) => ({
        time: slot.time,
        status,
      })),
    };
  },

  /** GET /owner/report */
  async ownerReport(input, date = todayInIndia(), scope) {
    const { turf } = await resolveOwner({ ...input, scopeVenueId: scope.venueId });
    const day = await ownerDay(turf.id, date);
    return {
      date,
      date_label: dateLabel(date),
      venue: turf.raw.name || '',
      total_bookings: day.rows.length,
      total_revenue: day.totals.total,
      paid_revenue: day.totals.paid,
      pending_revenue: day.totals.pending,
      bookings: day.rows,
    };
  },

  /** GET /owner/slots */
  async ownerSlots(input, date = todayInIndia(), scope) {
    const { turf } = await resolveOwner({ ...input, scopeVenueId: scope.venueId });
    const bookings = await bookingsRepository.listByTurfAndDate(turf.id, date);
    return {
      venue: turf.raw.name || '',
      date,
      date_label: dateLabel(date),
      slots: slotStates(bookings).map(({ slot, status, booking }) => ({
        id: slot.id,
        time: slot.time,
        status,
        ...(status === 'booked' && { booked_by: customerOf(booking).customer }),
      })),
    };
  },

  /**
   * POST /owner/slot/toggle. Block: adds an owner block (refused if the slot is booked).
   * Unblock: removes owner / external blocks only, never split-payment holds or bookings.
   */
  async toggleSlot({ email, owner_phone, time, action, date = todayInIndia() }, scope) {
    const { ownerId, turf } = await resolveOwner({
      email,
      ownerPhone: owner_phone,
      scopeVenueId: scope.venueId,
    });
    const slot = findSlotByTime(time);
    if (!slot) throw new BadRequestError('Unknown time slot');
    const slotDate = toSlotDate(date);
    const onSlot = (b) => isOnSlotDate(b.monthSlot, slotDate) && bookingMatchesSlot(b, slot);
    const isRemovableBlock = (b) =>
      b.status === BOOKING_STATUS.BLOCKED && !b.splitGroupId && !b.holdExpiresAt;

    await runTransaction(async (tx) => {
      if (action === 'block') {
        const active = (await bookingsRepository.listByTurf(turf.id, { tx })).filter(
          (b) => onSlot(b) && isActiveBlocking(b),
        );
        if (active.some((b) => b.status !== BOOKING_STATUS.BLOCKED)) {
          throw new UnprocessableError('Cannot block a slot that is already booked');
        }
        if (active.length) return; // already blocked
        await bookingsRepository.append(
          turf.id,
          [
            {
              turfId: turf.id,
              timeSlot: slot.label,
              daySlot: slotDate.daySlot,
              monthSlot: slotDate.monthSlot,
              userUid: `owner_${ownerId}`,
              status: BOOKING_STATUS.BLOCKED,
              price: 0,
              transactionId: `block_${Date.now()}`,
              commission: 0,
              payout: 0,
              paid: PAYOUT_STATUS.NOT_PAID,
              bookingDate: Timestamp.now(),
              source: 'owner_block',
              blockedBy: 'owner',
              blockedVia: 'whatsapp',
            },
          ],
          { tx },
        );
        return;
      }

      let removed = 0;
      await bookingsRepository.replace(
        turf.id,
        (stored) =>
          stored.filter((raw) => {
            const b = normalizeBooking(raw, turf.id);
            if (onSlot(b) && isRemovableBlock(b)) {
              removed += 1;
              return false;
            }
            return true;
          }),
        { tx },
      );
      if (removed === 0) throw new UnprocessableError('Slot is not blocked');
    });

    return {
      message: `${slot.time} — ${action === 'block' ? 'BLOCKED' : 'UNBLOCKED'}`,
      slot: { time: slot.time, status: action === 'block' ? 'blocked' : 'available', date },
    };
  },
};
