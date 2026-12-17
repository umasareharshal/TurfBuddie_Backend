/** Small, total (never throwing) converters for loosely typed Firestore values. */

/** @returns {string | null} */
export function toStringOrNull(value) {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
}

/** Numbers, or numeric strings like "600" (stored for some turf prices). @returns {number | null} */
export function toNumberOrNull(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && /^\s*-?\d+(\.\d+)?\s*$/.test(value)) return Number(value);
  return null;
}

/** @returns {boolean | null} */
export function toBooleanOrNull(value) {
  if (typeof value === 'boolean') return value;
  if (value === 'true') return true;
  if (value === 'false') return false;
  return null;
}

/** Lower-cased, trimmed string (e.g. booking status "Confirmed" -> "confirmed"). */
export function toLowerOrNull(value) {
  const str = toStringOrNull(value);
  return str === null ? null : str.trim().toLowerCase();
}

/** First value that is not null, undefined or an empty string. */
export function firstPresent(...values) {
  return values.find((v) => v !== null && v !== undefined && v !== '') ?? null;
}

/** Arrays stay arrays; maps keyed by id (an older `timeSlots` shape) become their values. */
export function toArray(value) {
  if (Array.isArray(value)) return value;
  if (value && typeof value === 'object') return Object.values(value);
  return [];
}

/** Only the string items of an array. */
export function toStringArray(value) {
  return toArray(value).filter((item) => typeof item === 'string');
}

/** Removes keys whose value is undefined (Firestore rejects undefined values). */
export function withoutUndefined(object) {
  return Object.fromEntries(Object.entries(object).filter(([, v]) => v !== undefined));
}
