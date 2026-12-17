/**
 * Zod field types for READING Firestore documents.
 *
 * Production data is inconsistent (see docs/db-schema.md), so read schemas never reject a
 * document: each field type converts whatever is stored into one clean type, or null.
 * Write validation uses strict Zod schemas in each module instead.
 */
import { z } from 'zod';

import { toDate } from './dates.js';
import {
  toArray,
  toBooleanOrNull,
  toLowerOrNull,
  toNumberOrNull,
  toStringArray,
  toStringOrNull,
} from './values.js';

// z.preprocess (not .transform) so the converter also runs for keys missing from the document:
// in Zod 4 a transform on a missing key fails as "nonoptional".
const field = (convert) => z.preprocess((value) => convert(value), z.any());

export const fields = Object.freeze({
  /** string | null (numbers become strings) */
  string: () => field(toStringOrNull),
  /** lower-cased string | null, for status-like values */
  lower: () => field(toLowerOrNull),
  /** number | null (numeric strings are converted) */
  number: () => field(toNumberOrNull),
  /** boolean | null */
  boolean: () => field(toBooleanOrNull),
  /** Date | null, from any of the stored date formats */
  date: () => field(toDate),
  /** string[] (non-strings dropped, missing -> []) */
  stringArray: () => field(toStringArray),
  /** unknown[] (map-shaped arrays converted, missing -> []) */
  array: () => field(toArray),
  /** plain object | null */
  map: () => field((v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : null)),
  /** value kept as-is (e.g. GeoPoint); missing -> null */
  raw: () => field((v) => v ?? null),
  /** custom converter */
  custom: (convert) => field(convert),
});
