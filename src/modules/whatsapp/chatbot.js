/**
 * TurfBuddie WhatsApp chatbot (port of the web app's lib/hellotick/chatbot-final.ts).
 *
 *   PLAYERS -> pick a city -> pick a turf -> today's slots -> booking link to the web app
 *   OWNERS  -> owner panel, only when the message comes from an owner's registered number
 *
 * `respond` returns the replies instead of sending them, so the flow is easy to test.
 * Fixes: availability is read from Turfs.timeSlots (the old bot read a `Bookings` collection
 * that does not exist, so every slot showed as free); "today" is the date in India; owner
 * identity is the sender's WhatsApp number instead of a typed number.
 */
import { config } from '#src/config/index.js';
import { bookingsRepository } from '#src/modules/bookings/bookings.repository.js';
import { turfsRepository } from '#src/modules/turfs/turfs.repository.js';
import { slotStates } from '#src/modules/v1/v1-slots.js';

import { OWNER_COMMANDS, botOwner, ownerContext, ownerForPhone } from './bot-owner.js';
import { parseDateArg, parseSlotRange, slotByStart } from './bot-time.js';

const WEB_APP_FALLBACK = 'https://www.turfbuddie.com';

const WELCOME =
  `👋 *Welcome to TurfBuddie!*\n\n` +
  `I'm your smart turf booking assistant.\n\n` +
  `⚽ Send *PLAYERS* to browse & book slots\n` +
  `🏟️ Send *OWNERS* for the owner panel\n\n` +
  `_TurfBuddie_`;

const UNKNOWN = `I didn't understand that.\n\n⚽ Send *PLAYERS* to book a slot\n🏟️ Send *OWNERS* for owner panel\n💬 Send *HI* for the menu`;

const NOT_OWNER =
  `❌ This WhatsApp number is not registered as a turf owner.\n\n` +
  `Message us from the mobile number on your owner account, or contact support to register your turf.\n\n` +
  `_Send *HI* to go back to the menu_`;

const NO_TURF = (name) =>
  `Verified as *${name}*, but no turf is linked to your account yet.\n\nContact support to link your turf.`;

/** A single slot from "6 PM", "6 PM TODAY", "6-7 PM"; null otherwise. */
function singleSlot(text) {
  const starts = parseSlotRange(text);
  return starts?.length === 1 ? slotByStart(starts[0]) : null;
}

async function cities() {
  const turfs = await turfsRepository.list({ activeOnly: true });
  return [...new Set(turfs.map((t) => t.city).filter(Boolean))].sort();
}

async function turfsIn(city) {
  const turfs = await turfsRepository.list({ activeOnly: true });
  return turfs
    .filter((t) => (t.city ?? '').toLowerCase() === city.toLowerCase())
    .map((t) => ({ id: t.id, name: t.raw.name || 'Unnamed Turf' }));
}

async function todaysSlots(turfId, now) {
  const today = parseDateArg('', now);
  const bookings = await bookingsRepository.listByTurfAndDate(turfId, today.date);
  const states = slotStates(bookings, now);
  return {
    today,
    states,
    available: states.filter((s) => s.status === 'available').map((s) => s.slot.label),
  };
}

export const chatbot = {
  /**
   * @param {{ phone: string, text?: string }} message phone as "+91XXXXXXXXXX"
   * @param {{ session: object, now?: Date }} state
   * @returns {Promise<{ replies: string[], session: object | null, step: string }>}
   *   session: the new session to save (null = unchanged)
   */
  async respond({ phone, text: rawText = '' }, { session, now = new Date() }) {
    const raw = String(rawText).trim();
    const text = raw.toUpperCase();
    const out = (replies, step, newSession = null) => ({
      replies: [].concat(replies),
      step,
      session: newSession,
    });

    // Owner identity is checked on every message: a stale session never grants access.
    const ownerPanel = async () => {
      const { owner, turf } = await ownerForPhone(phone);
      if (!owner) return { error: out(NOT_OWNER, 'owner_not_registered', {}) };
      if (!turf) return { error: out(NO_TURF(owner.name || 'Owner'), 'owner_no_turf', {}) };
      return { ctx: ownerContext(owner, turf) };
    };

    if (['HI', 'HELLO', 'START', 'MENU', 'HELP'].includes(text)) {
      if (session.ownerMode) {
        const { ctx, error } = await ownerPanel();
        if (error) return error;
        return out(
          `🏟️ *Owner Panel — ${ctx.turfName}*\n👤 Logged in as ${ctx.ownerName}\n\n${OWNER_COMMANDS}`,
          'owner_menu',
        );
      }
      return out(WELCOME, 'welcome', {});
    }

    if (['OWNERS', 'OWNER', 'OWNER UPDATE'].includes(text)) {
      const { ctx, error } = await ownerPanel();
      if (error) return error;
      const headline = session.ownerMode
        ? `🏟️ *Owner Panel*`
        : `✅ *Verified! Welcome, ${ctx.ownerName}*`;
      return out(await botOwner.panel(ctx, headline, now), 'owner_panel', { ownerMode: true });
    }

    if (
      text === 'PLAYERS' ||
      (!session.ownerMode && ['SLOTS', 'SLOTS TODAY', 'BOOK'].includes(text))
    ) {
      const list = await cities();
      if (!list.length) return out('No cities available. Try again later.', 'no_cities');
      return out(
        `📍 *Select Your City*\n\n${list.map((c, i) => `${i + 1}. *${c}*`).join('\n')}\n\n_Reply with number or city name_`,
        'city_selection',
        { waitingFor: 'city', cities: list },
      );
    }

    if (session.ownerMode) {
      const { ctx, error } = await ownerPanel();
      if (error) return error;
      return this.ownerCommand(text, ctx, now);
    }

    if (session.waitingFor === 'city') {
      const list = session.cities ?? [];
      const city = /^\d+$/.test(text)
        ? list[Number(text) - 1]
        : list.find((c) => c.toLowerCase().includes(raw.toLowerCase()));
      if (!city) {
        return /^\d+$/.test(text)
          ? out(`Invalid number. Reply with 1–${list.length}`, 'invalid_city')
          : out(
              `❓ City not found.\n\nAvailable cities:\n${list.map((c, i) => `${i + 1}. ${c}`).join('\n')}\n\n_Reply with number or exact city name_`,
              'invalid_city',
            );
      }
      const turfs = await turfsIn(city);
      if (!turfs.length)
        return out(
          `No turfs found in *${city}*.\n\nSend *PLAYERS* to try another city.`,
          'no_turfs',
        );
      return out(
        `🏟️ *Turfs in ${city}*\n\n${turfs.map((t, i) => `${i + 1}. *${t.name}*`).join('\n')}\n\n_Reply with turf number or name_`,
        'turf_selection',
        { waitingFor: 'turf', selectedCity: city, turfs, cities: list },
      );
    }

    if (session.waitingFor === 'turf') {
      const turfs = session.turfs ?? [];
      const turf = /^\d+$/.test(text)
        ? turfs[Number(text) - 1]
        : turfs.find((t) => t.name.toLowerCase().includes(raw.toLowerCase()));
      if (!turf) {
        return /^\d+$/.test(text)
          ? out(`Invalid number. Reply with 1–${turfs.length}`, 'invalid_turf')
          : out(
              `❓ Turf not found.\n\nAvailable turfs:\n${turfs.map((t, i) => `${i + 1}. ${t.name}`).join('\n')}\n\n_Reply with number or turf name_`,
              'invalid_turf',
            );
      }
      return this.showSlots(turf, now);
    }

    const asked = singleSlot(text);
    if (asked && !text.startsWith('BOOK')) {
      if (!session.selectedTurf)
        return out(`Please select a turf first.\n\nSend *PLAYERS* to start.`, 'slot_query');
      const { states } = await todaysSlots(session.selectedTurf.id, now);
      const state = states.find((s) => s.slot.id === asked.id);
      const name = session.selectedTurf.name;
      if (state.status === 'available') {
        return out(
          `✅ *${asked.label}* is AVAILABLE at *${name}*!\n\nTo book, send:\n*BOOK ${asked.label}*`,
          'slot_query',
        );
      }
      return out(
        `❌ *${asked.label}* is already BOOKED at *${name}*.\n\nSend *PLAYERS* to see other available times.`,
        'slot_query',
      );
    }

    if (/^\d+$/.test(text) && session.waitingFor === 'booking') {
      const slots = session.availableSlots ?? [];
      const label = slots[Number(text) - 1];
      if (!label) return out(`Invalid number. Reply with 1–${slots.length}`, 'invalid_slot');
      if (!session.selectedTurf)
        return out('Please select a turf first. Send *PLAYERS* to start.', 'no_turf');
      return this.bookingLink(session.selectedTurf, label, now);
    }

    if (text.startsWith('BOOK ')) {
      if (!session.selectedTurf)
        return out('Please select a turf first. Send *PLAYERS* to start.', 'no_turf');
      const starts = parseSlotRange(text.slice(5));
      if (starts && starts.length > 1) {
        return out(
          `Please book one slot at a time:\n\n${starts.map((s, i) => `${i + 1}. BOOK ${slotByStart(s).label}`).join('\n')}`,
          'book_range',
        );
      }
      if (!starts) {
        return out(
          `*${text.slice(5).trim()}* is not in today's schedule.\n\nSlots run from 6 AM to 9 PM.\n\nSend *PLAYERS* to view available slots.`,
          'book_invalid',
        );
      }
      return this.bookingLink(session.selectedTurf, slotByStart(starts[0]).label, now);
    }

    return out(UNKNOWN, 'unknown_command');
  },

  async showSlots(turf, now) {
    const { today, states, available } = await todaysSlots(turf.id, now);
    const display = states
      .map(({ slot, status }) =>
        status === 'available' ? `*${slot.label}* ✅` : `~~${slot.label}~~ ❌`,
      )
      .join('\n');
    if (!available.length) {
      return {
        replies: [
          `*${turf.name}*\n📅 Today, ${today.label}\n\n${display}\n\n_All slots booked. Send *PLAYERS* to try another turf._`,
        ],
        step: 'show_slots',
        session: { selectedTurf: turf },
      };
    }
    const quick = available
      .slice(0, 5)
      .map((s, i) => `${i + 1}. ${s}`)
      .join('\n');
    return {
      replies: [
        `*${turf.name}*\n📅 Today, ${today.label}\n\n${display}\n\n*Quick book (reply with number):*\n${quick}\n\n_Or send: *BOOK 5 PM - 6 PM*_`,
      ],
      step: 'show_slots',
      session: { waitingFor: 'booking', selectedTurf: turf, availableSlots: available.slice(0, 5) },
    };
  },

  /** Checks the slot is still free and sends the web booking page (payment happens there). */
  async bookingLink(turf, label, now) {
    const { today, states } = await todaysSlots(turf.id, now);
    const state = states.find((s) => s.slot.label === label);
    if (!state || state.status !== 'available') {
      return {
        replies: [`Sorry, *${label}* is already booked.\n\nSend *PLAYERS* to see other times.`],
        step: 'slot_taken',
        session: null,
      };
    }
    const base = (config.webApp.url ?? WEB_APP_FALLBACK).replace(/\/$/, '');
    const link = `${base}/turfs/${encodeURIComponent(turf.id)}?date=${today.date}&slot=${encodeURIComponent(label)}`;
    return {
      replies: [
        `⚡ *Almost there!*\n\n📍 ${turf.name}\n📅 Today, ${today.label}\n⏰ ${label}\n\n👉 *Tap to confirm & pay:*\n${link}\n\n_Send *PLAYERS* to book another slot_`,
      ],
      step: 'booking_link_sent',
      session: { selectedTurf: turf },
    };
  },

  async ownerCommand(text, ctx, now) {
    const m = (re) => text.match(re);
    const reply = (message, step, session = null) => ({ replies: [message], step, session });
    let r;
    if ((r = m(/^CLOSE\s*ALL(?:\s+(.+))?$/)))
      return reply(await botOwner.closeAll(ctx, r[1], now), 'day_closed');
    if ((r = m(/^OPEN\s*ALL(?:\s+(.+))?$/)))
      return reply(await botOwner.openAll(ctx, r[1], now), 'day_opened');
    if ((r = m(/^UNBLOCK(?:\s+(.+))?$/)))
      return reply(await botOwner.unblock(ctx, r[1] ?? '', now), 'slot_unblocked');
    if ((r = m(/^BLOCK(?:\s+(.+))?$/)))
      return reply(await botOwner.block(ctx, r[1] ?? '', now), 'slot_blocked');
    if ((r = m(/^BOOK(?:\s+(.+))?$/)))
      return reply(await botOwner.book(ctx, r[1] ?? '', now), 'owner_booked');
    if ((r = m(/^SLOTS?(?:\s+(.+))?$/)))
      return reply(await botOwner.slots(ctx, r[1], now), 'owner_slots');
    if ((r = m(/^REPORT(?:\s+(.+))?$/)))
      return reply(await botOwner.report(ctx, r[1], now), 'owner_report');
    if ((r = m(/^CANCEL(?:\s+(.+))?$/)))
      return reply(await botOwner.cancel(ctx, r[1] ?? '', now), 'booking_cancelled');
    if (['LOGOUT', 'EXIT'].includes(text)) {
      return reply(
        `👋 Logged out of the owner panel.\n\nSend *OWNER* to log in again, or *HI* for the menu.`,
        'owner_logout',
        {},
      );
    }
    return reply(`🏟️ *Owner Panel — ${ctx.turfName}*\n\n${OWNER_COMMANDS}`, 'owner_help');
  },
};
