/**
 * Production stores dates in several formats, sometimes in the same field:
 *   Firestore Timestamp, serialized Timestamp ({ _seconds, _nanoseconds } or { seconds, nanoseconds }),
 *   ISO string, "YYYY-MM-DD HH:MM:SS" string, epoch milliseconds or seconds (number), JS Date.
 * These helpers turn any of them into a JS Date.
 */

const EPOCH_SECONDS_LIMIT = 1e11; // below this a number is treated as seconds, above as milliseconds

function fromSecondsAndNanos(seconds, nanos = 0) {
  return new Date(seconds * 1000 + Math.floor(nanos / 1e6));
}

const isValid = (date) => date instanceof Date && !Number.isNaN(date.getTime());

/**
 * @param {unknown} value
 * @returns {Date | null} null when the value is missing or not a recognisable date
 */
export function toDate(value) {
  if (value === null || value === undefined || value === '') return null;

  if (value instanceof Date) return isValid(value) ? value : null;

  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    const date = new Date(value < EPOCH_SECONDS_LIMIT ? value * 1000 : value);
    return isValid(date) ? date : null;
  }

  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^\d+$/.test(trimmed)) return toDate(Number(trimmed));
    // "2026-06-07 06:59:44" (no timezone) is stored by HelloTick in UTC.
    const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(trimmed)
      ? `${trimmed.replace(' ', 'T')}Z`
      : trimmed;
    const date = new Date(normalized);
    return isValid(date) ? date : null;
  }

  if (typeof value === 'object') {
    if (typeof value.toDate === 'function') {
      const date = value.toDate();
      return isValid(date) ? date : null;
    }
    if (typeof value._seconds === 'number')
      return fromSecondsAndNanos(value._seconds, value._nanoseconds);
    if (typeof value.seconds === 'number')
      return fromSecondsAndNanos(value.seconds, value.nanoseconds);
  }

  return null;
}

/** @returns {string | null} ISO 8601 string, or null when the value is not a date */
export function toIsoString(value) {
  return toDate(value)?.toISOString() ?? null;
}
