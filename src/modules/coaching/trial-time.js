/**
 * Trial times. Trial slots, weekly working hours and the dates customers pick are India time
 * (IST, UTC+5:30, no daylight saving); trials are stored as exact instants (`start`, a Date).
 * Pure functions, no I/O.
 */
import { WEEKDAYS } from './coaching.model.js';

const IST_OFFSET_MS = 330 * 60 * 1000;
const MINUTE_MS = 60 * 1000;

export const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
export const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** "06:30" -> 390 */
export const toMinutes = (hhmm) => {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
};

/** 390 -> "06:30" */
export const fromMinutes = (minutes) =>
  `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;

/**
 * The instant for a date and time in India, or null when the date is not a real date.
 * @param {string} date "YYYY-MM-DD"  @param {string} time "HH:mm"
 */
export function fromIst(date, time) {
  if (!DATE_RE.test(date) || !TIME_RE.test(time)) return null;
  const [y, mo, d] = date.split('-').map(Number);
  const utc = Date.UTC(y, mo - 1, d, ...time.split(':').map(Number));
  const check = new Date(Date.UTC(y, mo - 1, d));
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d) {
    return null;
  }
  return new Date(utc - IST_OFFSET_MS);
}

/** { date: "YYYY-MM-DD", time: "HH:mm", day: "mon".."sun", minutes } of an instant in India. */
export function toIst(instant) {
  const shifted = new Date(instant.getTime() + IST_OFFSET_MS);
  const date = shifted.toISOString().slice(0, 10);
  const minutes = shifted.getUTCHours() * 60 + shifted.getUTCMinutes();
  const day = WEEKDAYS[(shifted.getUTCDay() + 6) % 7]; // getUTCDay: 0 = Sunday
  return { date, time: fromMinutes(minutes), day, minutes };
}

/** "Sat 6 Dec, 7:00 AM" for messages. */
export function formatIst(instant) {
  return new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata',
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  })
    .format(instant)
    .replace(/\b(am|pm)\b/, (m) => m.toUpperCase());
}

export const addMinutes = (instant, minutes) => new Date(instant.getTime() + minutes * MINUTE_MS);

/** Whether two [start, end) intervals overlap. */
export const overlaps = (aStart, aEnd, bStart, bEnd) => aStart < bEnd && bStart < aEnd;

/** Checks weekly windows: valid times, start before end, no overlaps on the same day. */
export function availabilityProblem(windows) {
  for (const w of windows) {
    if (toMinutes(w.start) >= toMinutes(w.end))
      return `${w.day} ${w.start}-${w.end}: start must be before end`;
  }
  for (const day of WEEKDAYS) {
    const list = windows
      .filter((w) => w.day === day)
      .sort((a, b) => toMinutes(a.start) - toMinutes(b.start));
    for (let i = 1; i < list.length; i += 1) {
      if (toMinutes(list[i].start) < toMinutes(list[i - 1].end)) {
        return `${day}: ${list[i - 1].start}-${list[i - 1].end} and ${list[i].start}-${list[i].end} overlap`;
      }
    }
  }
  return null;
}
