/**
 * Trial slots: the trial sessions a coach offers, stored on the coach (`coaches/{id}.trialSlots`).
 *
 *   { id, active, days: ['mon', ...], start: '07:00', durationMinutes, mode: venue | home,
 *     venueKey (venue mode), sportId, capacity, price (₹, 0 = free), ageGroups, skillLevels
 *     ([] = any level), validFrom / validUntil ('YYYY-MM-DD' or null), note, cancelledDates }
 *
 * A slot on one date is an occurrence (slot id + start instant). It takes up to `capacity`
 * bookings; confirmed trials and unpaid ones whose hold is running count. An @Home slot always
 * has capacity 1 (one address). Retiring a slot (active: false) or editing it only changes what
 * can be booked from then on: existing bookings keep the time, price and venue they were booked
 * with. To drop a date that has bookings the coach cancels that date (everyone is refunded).
 *
 * Pure functions, no I/O.
 */
import { AGE_GROUPS, WEEKDAYS } from './coaching.model.js';
import { TRIAL_STATUS } from './trial.model.js';
import { addMinutes, formatIst, fromIst, toIst, toMinutes } from './trial-time.js';

/** Age group of a student (kids: up to 12, teens: 13-17, adults: 18+). */
export const ageGroupOf = (age) => (age <= 12 ? 'kids' : age <= 17 ? 'teens' : 'adults');

/** Weekday ('mon'..'sun') of an India date. */
export const dayOf = (date) => toIst(fromIst(date, '12:00')).day;

/** The instant an occurrence starts. */
export const occurrenceStart = (slot, date) => fromIst(date, slot.start);

/** Whether the slot runs on this India date: active, its weekday, in range, not cancelled. */
export function runsOn(slot, date) {
  return (
    slot.active &&
    slot.days.includes(dayOf(date)) &&
    (!slot.validFrom || date >= slot.validFrom) &&
    (!slot.validUntil || date <= slot.validUntil) &&
    !slot.cancelledDates.includes(date)
  );
}

/** Whether the slot can still be booked on some date from `today` on. */
export const isOffered = (slot, today) =>
  slot.active && (!slot.validUntil || slot.validUntil >= today);

/** Whether a trial was booked on this occurrence (any status). */
export const inOccurrence = (trial, slotId, start) =>
  Boolean(slotId) && trial.slotId === slotId && trial.start?.getTime() === start.getTime();

/** Whether a trial takes one of the occurrence's places now. */
export function holdsPlace(trial, slotId, start, now) {
  if (!inOccurrence(trial, slotId, start)) return false;
  if (trial.status === TRIAL_STATUS.CONFIRMED) return true;
  return (
    trial.status === TRIAL_STATUS.AWAITING_PAYMENT &&
    Boolean(trial.holdExpiresAt) &&
    trial.holdExpiresAt > now
  );
}

/** Places taken on an occurrence, leaving out `exceptId`. */
export const placesTaken = (trials, slotId, start, now, exceptId) =>
  trials.filter((t) => t.id !== exceptId && holdsPlace(t, slotId, start, now)).length;

/** Who may book: problem text, or null when the student fits the slot. */
export function studentProblem(slot, { studentAge, skillLevel }) {
  const group = ageGroupOf(studentAge);
  if (!slot.ageGroups.includes(group)) {
    return `This trial is for ${slot.ageGroups.join(', ')} (the student is in ${group}).`;
  }
  if (slot.skillLevels.length && !slot.skillLevels.includes(skillLevel)) {
    return `This trial is for ${slot.skillLevels.join(', ')} players.`;
  }
  return null;
}

const datesOverlap = (a, b) =>
  (!a.validUntil || !b.validFrom || a.validUntil >= b.validFrom) &&
  (!b.validUntil || !a.validFrom || b.validUntil >= a.validFrom);

const minutesOverlap = (a, b) =>
  toMinutes(a.start) < toMinutes(b.start) + b.durationMinutes &&
  toMinutes(b.start) < toMinutes(a.start) + a.durationMinutes;

/**
 * Checks a slot against the coach's profile and their other slots.
 * @param {object} slot  the slot as it would be stored
 * @param {object} coach the coach (sportIds, modes, ageGroups)
 * @param {object[]} otherSlots the coach's other slots
 * @param {string[]} venueKeys keys of the coach's venues
 * @returns {string | null} what is wrong, or null
 */
export function slotProblem(slot, coach, otherSlots, venueKeys) {
  if (!coach.sportIds.includes(slot.sportId)) {
    return 'Pick one of the sports on your profile (sportId).';
  }
  if (!coach.modes.includes(slot.mode)) {
    return slot.mode === 'home'
      ? 'Add @Home coaching to your profile before offering @Home trials.'
      : 'Add a venue to your profile before offering venue trials.';
  }
  if (slot.mode === 'venue' && !venueKeys.includes(slot.venueKey)) {
    return 'Pick one of the venues on your profile (venueKey).';
  }
  if (slot.mode === 'home' && slot.capacity !== 1) {
    return '@Home trials take one booking at a time (capacity 1).';
  }
  const outside = slot.ageGroups.filter((g) => !coach.ageGroups.includes(g));
  if (outside.length) {
    return `Your profile does not include ${outside.join(', ')}. Pick from ${coach.ageGroups.join(', ')}.`;
  }
  if (toMinutes(slot.start) % 15 !== 0) {
    return 'Start the trial on the quarter hour (e.g. 07:00, 07:15).';
  }
  if (toMinutes(slot.start) + slot.durationMinutes > 24 * 60) {
    return 'The trial must end by midnight.';
  }
  if (slot.validFrom && slot.validUntil && slot.validFrom > slot.validUntil) {
    return 'validFrom must be on or before validUntil.';
  }
  if (slot.active) {
    const clash = otherSlots.find(
      (o) =>
        o.active &&
        o.id !== slot.id &&
        o.days.some((d) => slot.days.includes(d)) &&
        datesOverlap(o, slot) &&
        minutesOverlap(o, slot),
    );
    if (clash) {
      const days = WEEKDAYS.filter((d) => clash.days.includes(d) && slot.days.includes(d));
      return `This overlaps your ${clash.start} trial slot on ${days.join(', ')}.`;
    }
  }
  return null;
}

/** "₹199" or "Free". */
export const priceLabel = (price) => (price > 0 ? `₹${price.toLocaleString('en-IN')}` : 'Free');

/**
 * Trial summary for coach cards and profiles: whether trials can be booked and the lowest
 * price, e.g. { available: true, priceFrom: 0, priceLabel: 'Free' } or 'From ₹199'.
 */
export function trialSummary(coach, today = toIst(new Date()).date) {
  const offered = coach.trialSlots.filter((s) => isOffered(s, today));
  if (!offered.length) return { available: false, priceFrom: null, priceLabel: null };
  const prices = offered.map((s) => s.price);
  const priceFrom = Math.min(...prices);
  const same = prices.every((p) => p === priceFrom);
  return {
    available: true,
    priceFrom,
    priceLabel: same || priceFrom === 0 ? priceLabel(priceFrom) : `From ${priceLabel(priceFrom)}`,
  };
}

/**
 * What customers see of a slot.
 * @param {object} slot
 * @param {{ sports: Map<string, object>, venues: Map<string, object> }} ctx  venues by key
 */
export function slotView(slot, ctx) {
  const venue = slot.venueKey ? (ctx.venues.get(slot.venueKey) ?? null) : null;
  const sport = ctx.sports.get(slot.sportId);
  return {
    id: slot.id,
    days: WEEKDAYS.filter((d) => slot.days.includes(d)),
    start: slot.start,
    end: endTime(slot),
    durationMinutes: slot.durationMinutes,
    mode: slot.mode,
    venue,
    sport: { id: slot.sportId, name: sport?.name ?? null },
    capacity: slot.capacity,
    price: slot.price,
    priceLabel: priceLabel(slot.price),
    ageGroups: AGE_GROUPS.filter((g) => slot.ageGroups.includes(g)),
    skillLevels: slot.skillLevels,
    validFrom: slot.validFrom,
    validUntil: slot.validUntil,
    note: slot.note,
  };
}

/** The coach's (and admins') view: also whether it is active and its cancelled dates ahead. */
export const ownSlotView = (slot, ctx, today = toIst(new Date()).date) => ({
  ...slotView(slot, ctx),
  active: slot.active,
  cancelledDates: slot.cancelledDates.filter((d) => d >= today).sort(),
  createdAt: slot.createdAt,
  updatedAt: slot.updatedAt,
});

/** "08:00" for a 07:00 slot of 60 minutes. */
export function endTime(slot) {
  const end = toMinutes(slot.start) + slot.durationMinutes;
  return `${String(Math.floor(end / 60) % 24).padStart(2, '0')}:${String(end % 60).padStart(2, '0')}`;
}

/** "Sat 6 Dec, 7:00 AM" of an occurrence. */
export const occurrenceLabel = (slot, date) => formatIst(occurrenceStart(slot, date));

/** The India dates from `today` for `days` days. */
export function nextDates(today, days) {
  const first = fromIst(today, '12:00');
  return Array.from({ length: days }, (_, i) => toIst(addMinutes(first, i * 24 * 60)).date);
}
