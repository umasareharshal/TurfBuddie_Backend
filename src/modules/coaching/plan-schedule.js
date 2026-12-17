/**
 * Weekly schedules of coaching plans (India time). Pure functions, no I/O.
 *
 * A coach's week is taken by "commitments": the days and times of group batches, and the
 * weekly slots one-to-one students picked. Trials are one-off times on the same calendar, so
 * commitments are expanded into dated intervals to keep trials off them, and upcoming trials
 * keep new weekly slots off their day and time.
 */
import { WEEKDAYS } from './coaching.model.js';
import { addMinutes, fromIst, fromMinutes, toIst, toMinutes } from './trial-time.js';

/**
 * @typedef {{ day: string, start: string, minutes: number, until?: string | null,
 *             label: string }} Commitment  until = last India date it applies (null = open)
 */

/** Whether two weekly slots overlap (same day, overlapping minutes). */
export const weeklyOverlap = (a, b) =>
  a.day === b.day &&
  toMinutes(a.start) < toMinutes(b.start) + b.minutes &&
  toMinutes(b.start) < toMinutes(a.start) + a.minutes;

/** Whether a weekly slot lies fully inside one of the coach's weekly windows. */
export const slotFitsAvailability = (slot, minutes, availability) =>
  availability.some(
    (w) =>
      w.day === slot.day &&
      toMinutes(w.start) <= toMinutes(slot.start) &&
      toMinutes(slot.start) + minutes <= toMinutes(w.end),
  );

/** Problem with a list of weekly slots (one per day, quarter hours, same India day), or null. */
export function slotsProblem(slots, minutes) {
  const days = new Set();
  for (const s of slots) {
    if (days.has(s.day)) return `Pick different days (${s.day} is chosen twice).`;
    days.add(s.day);
    if (toMinutes(s.start) % 15 !== 0)
      return `${s.day} ${s.start}: use a quarter hour (e.g. 07:00, 07:15).`;
    if (toMinutes(s.start) + minutes > 24 * 60)
      return `${s.day} ${s.start}: the session would end after midnight.`;
  }
  return null;
}

/** The first commitment a weekly slot clashes with, or null. */
export const clashWith = (slot, minutes, commitments) =>
  commitments.find((c) => weeklyOverlap({ ...slot, minutes }, c)) ?? null;

/**
 * Upcoming trial (start, durationMinutes) that falls on a weekly slot, or null. A one-to-one
 * student's weekly slot must not land on a trial that is already booked.
 */
export function trialOnSlot(slot, minutes, trials) {
  return (
    trials.find((t) => {
      const { day, minutes: m } = toIst(t.start);
      return weeklyOverlap(
        { ...slot, minutes },
        { day, start: fromMinutes(m), minutes: t.durationMinutes },
      );
    }) ?? null
  );
}

/**
 * Commitments as dated intervals from `now` for `days` India days, for the trial calendar.
 * @param {Commitment[]} commitments
 * @returns {{ start: Date, end: Date }[]}
 */
export function commitmentIntervals(commitments, now, days) {
  const today = toIst(now).date;
  const out = [];
  for (let i = 0; i <= days; i += 1) {
    const date = toIst(addMinutes(fromIst(today, '12:00'), i * 24 * 60)).date;
    const { day } = toIst(fromIst(date, '12:00'));
    for (const c of commitments) {
      if (c.day !== day || (c.until && date > c.until)) continue;
      const start = fromIst(date, c.start);
      out.push({ start, end: addMinutes(start, c.minutes) });
    }
  }
  return out;
}

/**
 * Free weekly start times per weekday for a one-to-one plan: inside the coach's weekly hours,
 * not on a commitment, every `stepMinutes` from each window's start.
 * @returns {{ day: string, times: string[] }[]} weekdays with at least one time
 */
export function freeWeeklySlots({ availability, minutes, commitments, stepMinutes }) {
  const result = [];
  for (const day of WEEKDAYS) {
    const times = [];
    for (const w of availability.filter((x) => x.day === day)) {
      for (let m = toMinutes(w.start); m + minutes <= toMinutes(w.end); m += stepMinutes) {
        const slot = { day, start: fromMinutes(m) };
        if (!clashWith(slot, minutes, commitments)) times.push(slot.start);
      }
    }
    if (times.length) result.push({ day, times: [...new Set(times)].sort() });
  }
  return result;
}
