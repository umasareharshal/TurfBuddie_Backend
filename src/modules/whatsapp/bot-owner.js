/**
 * WhatsApp owner panel. Identity = the WhatsApp number the message comes FROM (given by
 * HelloTick, cannot be typed): it must be a phone on an owner account. The old bot asked the
 * owner to type their number, so anyone knowing it could take over the panel.
 *
 * Commands and replies are the old bot's. Writes are transactional on Turfs.timeSlots;
 * unblock / open all remove owner blocks only (never split-payment or checkout holds).
 */
import { Timestamp } from 'firebase-admin/firestore';

import { runTransaction } from '#src/core/db/transaction.js';
import { isOnSlotDate, toSlotDate } from '#src/modules/bookings/booking-date.js';
import {
  BOOKING_STATUS,
  PAYOUT_STATUS,
  isActiveBlocking,
  normalizeBooking,
} from '#src/modules/bookings/booking.model.js';
import { bookingsRepository } from '#src/modules/bookings/bookings.repository.js';
import { ownersRepository } from '#src/modules/owners/owners.repository.js';
import { turfsRepository } from '#src/modules/turfs/turfs.repository.js';
import { V1_SLOTS, bookingMatchesSlot, slotStates } from '#src/modules/v1/v1-slots.js';
import { newRefCode } from '#src/modules/v1/v1.service.js';

import { parseDateArg, parseSlotRange, slotByStart } from './bot-time.js';

const DEFAULT_PRICE = 800;

export const OWNER_COMMANDS =
  `*Commands:*\n` +
  `• *SLOTS TODAY* / *SLOTS 30APR* — view slots for a date\n` +
  `• *BOOK 5PM* / *BOOK 6 PM TO 8 PM* — offline booking\n` +
  `• *BLOCK 10AM* / *BLOCK 6 TO 8 PM* — block slots\n` +
  `• *UNBLOCK 7AM* — reopen blocked slots\n` +
  `• *CLOSE ALL* / *OPEN ALL* — block/open the whole day\n` +
  `• *REPORT TODAY* — daily bookings + revenue\n` +
  `• *CANCEL TB-1234-5678* — cancel a booking by ref\n` +
  `• *LOGOUT* — exit the owner panel\n\n` +
  `_TurfBuddie Owner Panel_`;

/** Owner and their first turf for a WhatsApp number, or null. */
export async function ownerForPhone(phone) {
  const owner = await ownersRepository.findByPhone(phone);
  if (!owner) return { owner: null, turf: null };
  const [turf] = await turfsRepository.listByOwner(owner.id);
  return { owner, turf: turf ?? null };
}

export const ownerContext = (owner, turf) => ({
  ownerId: owner.id,
  ownerName: owner.name || 'Owner',
  turfId: turf.id,
  turfName: turf.raw.name || 'Your Turf',
  price: turf.price || DEFAULT_PRICE,
});

/** An owner block (not a split-payment or checkout hold). */
const isOwnerBlock = (b) =>
  b.status === BOOKING_STATUS.BLOCKED && !b.splitGroupId && !b.holdExpiresAt;

const onDate = (date) => {
  const slotDate = toSlotDate(date);
  return (b) => isOnSlotDate(b.monthSlot, slotDate);
};

async function dayBookings(turfId, date, tx) {
  const all = await bookingsRepository.listByTurf(turfId, { tx });
  return { all, day: all.filter(onDate(date)) };
}

function grid(states) {
  return states
    .map(({ slot, status }) => {
      if (status === 'booked') return `❌ ~${slot.label}~ booked`;
      if (status === 'blocked') return `🚫 ~${slot.label}~ blocked`;
      return `✅ *${slot.label}*`;
    })
    .join('\n');
}

const blockEntry = (ctx, slot, date) => {
  const slotDate = toSlotDate(date);
  return {
    turfId: ctx.turfId,
    timeSlot: slot.label,
    daySlot: slotDate.daySlot,
    monthSlot: slotDate.monthSlot,
    userUid: `owner_blocked_${ctx.ownerId}`,
    status: BOOKING_STATUS.BLOCKED,
    price: 0,
    transactionId: `block_${Date.now()}_${slot.id}`,
    commission: 0,
    payout: 0,
    paid: PAYOUT_STATUS.NOT_PAID,
    blockedBy: 'owner',
    blockedVia: 'whatsapp',
    source: 'whatsapp_owner',
    bookingDate: Timestamp.now(),
  };
};

export const botOwner = {
  async panel(ctx, headline, now = new Date()) {
    const today = parseDateArg('', now);
    const { day } = await dayBookings(ctx.turfId, today.date);
    return `${headline}\n📍 ${ctx.turfName}\n\n📅 Today, ${today.label}\n\n${grid(slotStates(day, now))}\n\n${OWNER_COMMANDS}`;
  },

  async slots(ctx, dateArg, now = new Date()) {
    const date = parseDateArg(dateArg, now);
    if (!date) return `❓ Couldn't read that date.\n\nTry: *SLOTS TODAY* or *SLOTS 30APR*`;
    const { day } = await dayBookings(ctx.turfId, date.date);
    return (
      `🏟️ *${ctx.turfName}*\n📅 ${date.isToday ? 'Today, ' : ''}${date.label}\n\n${grid(slotStates(day, now))}\n\n` +
      `_*BLOCK 10AM* • *UNBLOCK 7AM* • *BOOK 5PM* • *REPORT TODAY*_`
    );
  },

  async book(ctx, timeArg, now = new Date()) {
    const starts = parseSlotRange(timeArg);
    if (!starts) {
      return `❓ Couldn't read that time.\n\nTry: *BOOK 5PM* or *BOOK 6 PM TO 7 PM*\n_Slots run 6 AM – 9 PM_`;
    }
    const today = parseDateArg('', now);
    const slots = starts.map(slotByStart);
    const slotDate = toSlotDate(today.date);
    const out = await runTransaction(async (tx) => {
      const { all, day } = await dayBookings(ctx.turfId, today.date, tx);
      const states = slotStates(day, now);
      const taken = slots.filter(
        (s) => states.find((st) => st.slot.id === s.id).status !== 'available',
      );
      if (taken.length) return { ok: false, taken: taken.map((s) => s.label) };
      const refCode = newRefCode(now, new Set(all.map((b) => b.raw.refCode).filter(Boolean)));
      await bookingsRepository.append(
        ctx.turfId,
        slots.map((slot) => ({
          turfId: ctx.turfId,
          timeSlot: slot.label,
          daySlot: slotDate.daySlot,
          monthSlot: slotDate.monthSlot,
          userUid: `owner_offline_${ctx.ownerId}`,
          status: BOOKING_STATUS.BOOKED_OFFLINE,
          price: ctx.price,
          refCode,
          transactionId: refCode,
          paid: PAYOUT_STATUS.COLLECTED_BY_OWNER,
          source: 'whatsapp_owner',
          bookingDate: Timestamp.fromDate(now),
        })),
        { tx },
      );
      return { ok: true, refCode, total: ctx.price * slots.length };
    });
    if (!out.ok) {
      return `❌ Already booked/blocked today: *${out.taken.join('*, *')}*\n\nSend *SLOTS TODAY* to see availability.`;
    }
    const labels = slots.map((s) => s.label);
    return (
      `⚡ *Booking Confirmed!*\n\n📍 ${ctx.turfName}\n📅 Today, ${labels.join(' • ')}\n💰 ₹${out.total}\n🆔 Ref: *${out.refCode}*\n\n` +
      `✅ Website updated instantly — slot${labels.length > 1 ? 's' : ''} now show${labels.length > 1 ? '' : 's'} unavailable.\n\n` +
      `_Send *CANCEL ${out.refCode}* to undo_`
    );
  },

  async block(ctx, timeArg, now = new Date()) {
    const starts = parseSlotRange(timeArg);
    if (!starts) {
      return `❓ Couldn't read that time.\n\nTry: *BLOCK 10AM* or *BLOCK 6 PM TO 8 PM*\n_Slots run 6 AM – 9 PM_`;
    }
    const today = parseDateArg('', now);
    const slots = starts.map(slotByStart);
    const out = await runTransaction(async (tx) => {
      const { day } = await dayBookings(ctx.turfId, today.date, tx);
      const states = slotStates(day, now);
      const result = { blocked: [], booked: [], already: [] };
      for (const slot of slots) {
        const { status } = states.find((st) => st.slot.id === slot.id);
        if (status === 'booked') result.booked.push(slot.label);
        else if (status === 'blocked') result.already.push(slot.label);
        else result.blocked.push(slot);
      }
      if (result.blocked.length) {
        await bookingsRepository.append(
          ctx.turfId,
          result.blocked.map((slot) => blockEntry(ctx, slot, today.date)),
          { tx },
        );
      }
      return { ...result, blocked: result.blocked.map((s) => s.label) };
    });
    const lines = [];
    if (out.blocked.length) {
      lines.push(
        `🚫 *BLOCKED: ${out.blocked.join(', ')}*\n\n✅ Website updated instantly\n📲 Players will now see ${out.blocked.length > 1 ? 'these slots' : 'this slot'} as unavailable.`,
      );
    }
    if (out.booked.length) {
      lines.push(
        `❌ Already booked by a player (can't block): *${out.booked.join(', ')}*\nUse *CANCEL [REF]* first if needed (see *REPORT TODAY*).`,
      );
    }
    if (out.already.length) lines.push(`Already blocked: *${out.already.join(', ')}*`);
    lines.push(`_Send *UNBLOCK [time]* to reopen_`);
    return lines.join('\n\n');
  },

  async unblock(ctx, timeArg, now = new Date()) {
    const starts = parseSlotRange(timeArg);
    if (!starts)
      return `❓ Couldn't read that time.\n\nTry: *UNBLOCK 7AM* or *UNBLOCK 6 PM TO 8 PM*`;
    const today = parseDateArg('', now);
    const slots = starts.map(slotByStart);
    const isToday = onDate(today.date);
    const unblocked = new Set();
    await runTransaction(async (tx) => {
      await bookingsRepository.replace(
        ctx.turfId,
        (stored) =>
          stored.filter((raw) => {
            const b = normalizeBooking(raw, ctx.turfId);
            const slot = slots.find(
              (s) => isToday(b) && isOwnerBlock(b) && bookingMatchesSlot(b, s),
            );
            if (slot) unblocked.add(slot.label);
            return !slot;
          }),
        { tx },
      );
    });
    if (!unblocked.size) {
      return `*${slots.map((s) => s.label).join(', ')}* is not blocked today.\n\nSend *SLOTS TODAY* to see current status.`;
    }
    const list = slots.map((s) => s.label).filter((l) => unblocked.has(l));
    return `✅ *${list.join(', ')} UNBLOCKED*\n\n✅ Website updated instantly\n📲 ${list.length > 1 ? 'Slots are' : 'Slot is'} now open for booking.\n\n_Send *SLOTS TODAY* to see status_`;
  },

  async closeAll(ctx, dateArg, now = new Date()) {
    const date = parseDateArg(dateArg, now);
    if (!date) return `❓ Couldn't read that date.\n\nTry: *CLOSE ALL* or *CLOSE ALL 30APR*`;
    const count = await runTransaction(async (tx) => {
      const { day } = await dayBookings(ctx.turfId, date.date, tx);
      const open = slotStates(day, now).filter((st) => st.status === 'available');
      if (open.length) {
        await bookingsRepository.append(
          ctx.turfId,
          open.map(({ slot }) => blockEntry(ctx, slot, date.date)),
          { tx },
        );
      }
      return open.length;
    });
    if (!count)
      return `No open slots left on ${date.label} — everything is already booked or blocked.`;
    const suffix = date.isToday ? '' : ` ${date.label.replace(' ', '').toUpperCase()}`;
    return `🚫 *DAY CLOSED — ${date.label}*\n\n${count} open slots blocked.\n✅ Website updated instantly.\n\n_Send *OPEN ALL${suffix}* to reopen_`;
  },

  async openAll(ctx, dateArg, now = new Date()) {
    const date = parseDateArg(dateArg, now);
    if (!date) return `❓ Couldn't read that date.\n\nTry: *OPEN ALL* or *OPEN ALL 30APR*`;
    const isDay = onDate(date.date);
    let removed = 0;
    await runTransaction(async (tx) => {
      await bookingsRepository.replace(
        ctx.turfId,
        (stored) =>
          stored.filter((raw) => {
            const b = normalizeBooking(raw, ctx.turfId);
            const drop = isDay(b) && isOwnerBlock(b);
            if (drop) removed += 1;
            return !drop;
          }),
        { tx },
      );
    });
    if (!removed)
      return `No blocked slots on ${date.label}.\n\nSend *SLOTS TODAY* to see current status.`;
    return `✅ *DAY OPENED — ${date.label}*\n\n${removed} blocked slots reopened.\n✅ Website updated instantly.\n\n_Bookings by players were not touched_`;
  },

  async report(ctx, dateArg, now = new Date()) {
    const date = parseDateArg(dateArg, now);
    if (!date) return `❓ Couldn't read that date.\n\nTry: *REPORT TODAY* or *REPORT 30APR*`;
    const { day } = await dayBookings(ctx.turfId, date.date);
    const states = slotStates(day, now);
    const bookings = day.filter(
      (b) => isActiveBlocking(b, now) && b.status !== BOOKING_STATUS.BLOCKED,
    );
    const revenue = bookings.reduce((sum, b) => sum + (b.price || ctx.price), 0);
    const booked = states.filter((s) => s.status === 'booked').length;
    const blocked = states.filter((s) => s.status === 'blocked').length;
    const total = V1_SLOTS.length;
    const lines = bookings.map((b, i) => {
      const ref = b.raw.refCode || b.transactionId || '—';
      const pay =
        b.status === BOOKING_STATUS.CONFIRMED
          ? 'paid'
          : b.status === BOOKING_STATUS.BOOKED_OFFLINE
            ? 'offline'
            : 'pending';
      return `${i + 1}. ${b.timeSlot} — ₹${b.price || ctx.price} — ${ref} (${pay})`;
    });
    return (
      `📊 *Report — ${date.isToday ? 'Today, ' : ''}${date.label}*\n📍 ${ctx.turfName}\n\n` +
      `✅ Booked: ${booked} slots\n🚫 Blocked: ${blocked} slots\n⚡ Available: ${total - booked - blocked} slots\n\n` +
      `💰 Revenue: ₹${revenue}\n📈 Occupancy: ${((booked / total) * 100).toFixed(0)}%\n\n` +
      (lines.length ? `*Bookings:*\n${lines.join('\n')}\n\n` : `_No bookings yet_\n\n`) +
      `_Send *CANCEL [REF]* to cancel a booking_`
    );
  },

  /** Cancels every active entry with this ref. Paid bookings are NOT refunded automatically. */
  async cancel(ctx, refArg, now = new Date()) {
    const ref = String(refArg ?? '')
      .trim()
      .toUpperCase();
    if (!ref) {
      return `❓ Please include the booking reference.\n\nEg: *CANCEL TB-1234-5678*\n\n_Find ref codes in *REPORT TODAY*_`;
    }
    const matched = [];
    await runTransaction(async (tx) => {
      await bookingsRepository.replace(
        ctx.turfId,
        (stored) =>
          stored.map((raw) => {
            const b = normalizeBooking(raw, ctx.turfId);
            const code = String(raw.refCode || b.transactionId || '').toUpperCase();
            const cancellable =
              (isActiveBlocking(b, now) && b.status !== BOOKING_STATUS.BLOCKED) || isOwnerBlock(b);
            if (code !== ref || !cancellable) return raw;
            matched.push(b);
            return {
              ...raw,
              status: BOOKING_STATUS.CANCELLED,
              cancelledAt: now.toISOString(),
              cancelledVia: 'whatsapp_owner',
            };
          }),
        { tx },
      );
    });
    if (!matched.length) {
      return `❌ No active booking found with ref *${ref}* at ${ctx.turfName}.\n\nSend *REPORT TODAY* to see today's bookings & refs.`;
    }
    const wasPaid = matched.some((b) => b.status === BOOKING_STATUS.CONFIRMED);
    return (
      `🗑️ *Booking Cancelled*\n\n🆔 ${ref}\n⏰ ${matched.map((b) => b.timeSlot).join(', ')}\n📅 ${matched[0].monthSlot}\n\n` +
      `✅ Slot reopened on the website instantly.` +
      (wasPaid ? `\n\n⚠️ This booking was paid — please process the refund manually.` : '')
    );
  },
};
