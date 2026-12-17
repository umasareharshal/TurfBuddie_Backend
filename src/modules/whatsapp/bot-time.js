/**
 * Time and date input of the WhatsApp bot (same rules as the old chatbot), on the v1 slot
 * grid (15 one-hour slots, 6 AM to 9 PM). Dates are in India time and returned as
 * "YYYY-MM-DD"; the old bot used the server clock (UTC), so "today" was wrong before 05:30 IST.
 */
import { V1_SLOTS, todayInIndia } from '#src/modules/v1/v1-slots.js';

const STARTS = V1_SLOTS.map((s) => s.time); // "6 AM" ... "8 PM"

/** Slot by start label, e.g. "6 PM" -> { label: "6 PM - 7 PM", ... } */
export const slotByStart = (start) => V1_SLOTS.find((s) => s.time === start) ?? null;

/**
 * Flexible time -> slot start labels:
 *   "6PM" / "6 PM" / "6:00 PM"              -> ["6 PM"]
 *   "6 PM - 7 PM" / "6-7 PM" / "6 TO 7"     -> ["6 PM"]
 *   "6 TO 8 PM" / "6 SE 8 PM"               -> ["6 PM", "7 PM"]
 * A single time needs AM/PM (bare numbers are menu replies). In a range a missing AM/PM is
 * borrowed from the other side or inferred (9-11 AM, else PM); inferred ranges are capped at
 * 3 slots so a typo cannot block half a day.
 * @returns {string[] | null}
 */
export function parseSlotRange(arg) {
  const cleaned = String(arg ?? '')
    .toUpperCase()
    .replace(/\b(TODAY|TONIGHT|AAJ)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return null;

  const parts = cleaned.split(/\s*(?:–|-|\bTO\b|\bTAK\b|\bSE\b|\bT\b)\s*/).filter(Boolean);
  if (parts.length === 0 || parts.length > 2) return null;

  const parseOne = (s) => {
    const m = s.trim().match(/^(\d{1,2})(?:[:.]\d{2})?\s*(AM|PM)?$/);
    if (!m) return null;
    const h = Number.parseInt(m[1], 10);
    return h >= 1 && h <= 12 ? { h, mer: m[2] } : null;
  };

  const startT = parseOne(parts[0]);
  if (!startT) return null;
  const endT = parts.length === 2 ? parseOne(parts[1]) : null;
  if (parts.length === 2 && !endT) return null;
  if (!endT && !startT.mer) return null;

  const guess = (h) => (h >= 9 && h <= 11 ? 'AM' : 'PM');
  const candidates = (t, borrowed) =>
    t.mer ? [t.mer] : [...new Set([borrowed, guess(t.h), 'PM', 'AM'].filter(Boolean))];
  const endIndex = (label) => (label === '9 PM' ? STARTS.length : STARTS.indexOf(label));
  const inferred = !startT.mer || (endT !== null && !endT.mer);

  for (const sm of candidates(startT, endT?.mer)) {
    const si = STARTS.indexOf(`${startT.h} ${sm}`);
    if (si === -1) continue;
    if (!endT) return [STARTS[si]];
    for (const em of candidates(endT, sm)) {
      const ei = endIndex(`${endT.h} ${em}`);
      if (ei > si && (!inferred || ei - si <= 3)) return STARTS.slice(si, ei);
    }
  }
  return null;
}

const MONTHS = [
  'JANUARY',
  'FEBRUARY',
  'MARCH',
  'APRIL',
  'MAY',
  'JUNE',
  'JULY',
  'AUGUST',
  'SEPTEMBER',
  'OCTOBER',
  'NOVEMBER',
  'DECEMBER',
];

const ymd = (d) => d.toISOString().slice(0, 10);

/**
 * "" / TODAY / AAJ / TOMORROW / KAL / "30APR" / "30 APRIL" -> { date: "YYYY-MM-DD", label: "30 Apr", isToday }
 * @returns {{ date: string, label: string, isToday: boolean } | null}
 */
export function parseDateArg(arg, now = new Date()) {
  const a = String(arg ?? '')
    .trim()
    .toUpperCase();
  const today = todayInIndia(now);
  let date;
  if (!a || a === 'TODAY' || a === 'AAJ') date = today;
  else if (a === 'TOMORROW' || a === 'KAL') {
    date = ymd(new Date(Date.parse(`${today}T00:00:00Z`) + 24 * 60 * 60 * 1000));
  } else {
    const m = a.match(/^(\d{1,2})\s*([A-Z]{3,9})$/);
    if (!m) return null;
    const day = Number.parseInt(m[1], 10);
    const month = MONTHS.findIndex((name) => name.startsWith(m[2]));
    if (month === -1 || day < 1 || day > 31) return null;
    const d = new Date(Date.UTC(Number(today.slice(0, 4)), month, day));
    if (d.getUTCDate() !== day) return null; // e.g. 31 Feb
    date = ymd(d);
  }
  const d = new Date(`${date}T00:00:00Z`);
  const label = `${d.getUTCDate()} ${d.toLocaleDateString('en-US', { month: 'short', timeZone: 'UTC' })}`;
  return { date, label, isToday: date === today };
}
