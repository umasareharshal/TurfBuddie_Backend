/**
 * Coaching: coaches, the sports they teach and the cities they work in.
 *
 *   coaches/{coachId}            one document per coach or coach application
 *   coachingSports/{sportId}     sports admins configure (id = slug of the name)
 *   coachingCities/{cityId}      cities created from coach entries (id = slug of the name)
 *   coachIdDocAccessLogs/{id}    audit trail: who opened or changed a coach's ID document
 *
 * Coach lifecycle: pending (self-signup) -> approved | rejected; approved <-> suspended.
 * Coaches added by an admin start approved. Only approved coaches are public.
 *
 * Two kinds of times on a coach:
 *   availability  weekly working hours; one-to-one plan classes are picked inside them
 *   trialSlots    the trial sessions the coach offers (days, time, capacity, price...); trials
 *                 are booked only on these (trial-slots.js)
 */
import { z } from 'zod';

import { fields } from '#src/core/db/fields.js';
import { toArray, toNumberOrNull, toStringOrNull } from '#src/core/db/values.js';

export const COACH_STATUS = Object.freeze({
  PENDING: 'pending',
  APPROVED: 'approved',
  REJECTED: 'rejected',
  SUSPENDED: 'suspended',
});

export const COACH_SOURCE = Object.freeze({ SELF: 'self', ADMIN: 'admin' });

export const TEACHING_MODES = Object.freeze(['venue', 'home']);
/** kids: up to 12, teens: 13-17, adults: 18+ */
export const AGE_GROUPS = Object.freeze(['kids', 'teens', 'adults']);
export const GENDERS = Object.freeze(['male', 'female', 'other']);
export const PRICE_FORMATS = Object.freeze(['group', 'one_to_one']);
export const VENUE_TYPES = Object.freeze({ TURF: 'turf', OTHER: 'other' });

/** Full Aadhaar copies are not accepted (UIDAI guidance): only masked Aadhaar. */
export const ID_TYPES = Object.freeze([
  'pan',
  'driving_licence',
  'passport',
  'voter_id',
  'masked_aadhaar',
]);

/** The ID file is deleted this many days after the coach is approved or rejected. */
export const ID_DOC_RETENTION_DAYS = 30;
/** Admins open ID files through signed links that expire after this many minutes. */
export const ID_DOC_LINK_MINUTES = 10;

export const WEEKDAYS = Object.freeze(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']);

export const ID_DOC_ACCESS = Object.freeze({
  VIEW: 'view',
  UPLOAD: 'upload',
  REPLACE: 'replace',
  DELETE: 'delete',
});

// ---------------------------------------------------------------------------------------------
// Names: cities, areas, languages and sports are typed by people, so they are cleaned up once
// and compared by slug ("Nagpur", " nagpur", "NAGPUR" are the same city).
// ---------------------------------------------------------------------------------------------

/** Trims, collapses spaces; all-lower or all-upper text becomes Title Case ("nagpur" -> "Nagpur"). */
export function cleanName(value) {
  const text = String(value ?? '')
    .trim()
    .replace(/\s+/g, ' ');
  if (text !== text.toLowerCase() && text !== text.toUpperCase()) return text;
  return text
    .toLowerCase()
    .replace(/(^|[\s\-/(])(\p{L})/gu, (_m, sep, ch) => sep + ch.toUpperCase());
}

/** "Nagpur City" -> "nagpur-city". Empty when nothing usable is left. */
export function slugify(value) {
  return String(value ?? '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
}

/** Cleans names and drops duplicates (by slug), keeping the first spelling. */
export function uniqueNames(values) {
  const seen = new Map();
  for (const value of values ?? []) {
    const name = cleanName(value);
    const key = slugify(name);
    if (key && !seen.has(key)) seen.set(key, name);
  }
  return [...seen.values()];
}

// ---------------------------------------------------------------------------------------------
// Read schemas (never reject a stored document)
// ---------------------------------------------------------------------------------------------

const toVenue = (v) => ({
  type: v?.type === VENUE_TYPES.TURF ? VENUE_TYPES.TURF : VENUE_TYPES.OTHER,
  turfId: toStringOrNull(v?.turfId),
  name: toStringOrNull(v?.name),
  address: toStringOrNull(v?.address),
  area: toStringOrNull(v?.area),
});

const toPrice = (p) => ({
  mode: toStringOrNull(p?.mode),
  format: toStringOrNull(p?.format),
  pricePerMonth: toNumberOrNull(p?.pricePerMonth),
});

const toStrings = (v) => toArray(v).map(toStringOrNull).filter(Boolean);

/** A stored trial slot (see trial-slots.js); null when unusable. */
const toTrialSlot = (s) => {
  const slot = {
    id: toStringOrNull(s?.id),
    active: s?.active !== false,
    days: toStrings(s?.days).filter((d) => WEEKDAYS.includes(d)),
    start: toStringOrNull(s?.start),
    durationMinutes: toNumberOrNull(s?.durationMinutes),
    mode: toStringOrNull(s?.mode),
    venueKey: toStringOrNull(s?.venueKey),
    sportId: toStringOrNull(s?.sportId),
    capacity: toNumberOrNull(s?.capacity) ?? 1,
    price: toNumberOrNull(s?.price) ?? 0,
    ageGroups: toStrings(s?.ageGroups),
    skillLevels: toStrings(s?.skillLevels),
    validFrom: toStringOrNull(s?.validFrom),
    validUntil: toStringOrNull(s?.validUntil),
    note: toStringOrNull(s?.note),
    cancelledDates: toStrings(s?.cancelledDates),
    createdAt: toStringOrNull(s?.createdAt),
    updatedAt: toStringOrNull(s?.updatedAt),
  };
  return slot.id && slot.start && slot.durationMinutes && slot.mode && slot.days.length
    ? slot
    : null;
};

const coachReadSchema = z.object({
  status: fields.lower(),
  source: fields.lower(),
  createdBy: fields.string(),
  uid: fields.string(),
  email: fields.string(),
  phone: fields.string(),
  name: fields.string(),
  photoUrl: fields.string(),
  photoPath: fields.string(),
  gender: fields.lower(),
  sportIds: fields.stringArray(),
  experienceYears: fields.number(),
  bio: fields.string(),
  languages: fields.stringArray(),
  ageGroups: fields.stringArray(),
  modes: fields.stringArray(),
  cityId: fields.string(),
  area: fields.string(),
  venues: fields.custom((v) => toArray(v).map(toVenue)),
  homeWholeCity: fields.boolean(),
  homeAreas: fields.stringArray(),
  prices: fields.custom((v) =>
    toArray(v)
      .map(toPrice)
      .filter((p) => p.mode && p.format && p.pricePerMonth !== null),
  ),
  startingPrice: fields.number(),
  /** Weekly working hours (IST): [{ day: 'mon', start: '06:00', end: '09:00' }]. */
  availability: fields.custom((v) =>
    toArray(v)
      .map((w) => ({
        day: toStringOrNull(w?.day),
        start: toStringOrNull(w?.start),
        end: toStringOrNull(w?.end),
      }))
      .filter((w) => WEEKDAYS.includes(w.day) && w.start && w.end),
  ),
  trialSlots: fields.custom((v) => toArray(v).map(toTrialSlot).filter(Boolean)),
  featured: fields.boolean(),
  featuredRank: fields.number(),
  idType: fields.lower(),
  idLast4: fields.string(),
  idDocPath: fields.string(),
  idDocUploadedAt: fields.date(),
  idDocDeleteAfter: fields.date(),
  idDocDeletedAt: fields.date(),
  consentAt: fields.date(),
  verifiedBy: fields.string(),
  verifiedAt: fields.date(),
  approvedAt: fields.date(),
  rejectionReason: fields.string(),
  suspendedReason: fields.string(),
  createdAt: fields.date(),
  updatedAt: fields.date(),
});

export const normalizeCoach = (data) => coachReadSchema.parse(data);

const sportReadSchema = z.object({
  name: fields.string(),
  active: fields.boolean(),
  order: fields.number(),
  createdAt: fields.date(),
});

export const normalizeSport = (data) => sportReadSchema.parse(data);

const cityReadSchema = z.object({
  name: fields.string(),
  areas: fields.stringArray(),
  aliases: fields.stringArray(),
  createdAt: fields.date(),
});

export const normalizeCity = (data) => cityReadSchema.parse(data);

// ---------------------------------------------------------------------------------------------
// Write schemas (strict: refuse anything unexpected)
// ---------------------------------------------------------------------------------------------

const venueWrite = z
  .object({
    type: z.enum(Object.values(VENUE_TYPES)),
    turfId: z.string().min(1).nullable(),
    name: z.string().min(1).max(100).nullable(),
    address: z.string().max(200).nullable(),
    area: z.string().max(60).nullable(),
  })
  .strict();

const priceWrite = z
  .object({
    mode: z.enum(TEACHING_MODES),
    format: z.enum(PRICE_FORMATS),
    pricePerMonth: z.number().int().positive(),
  })
  .strict();

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const YMD = /^\d{4}-\d{2}-\d{2}$/;

/** Most trial slots one coach can have (active and retired). */
export const TRIAL_SLOT_LIMIT = 40;
export const SKILL_LEVELS = Object.freeze(['beginner', 'intermediate', 'advanced']);

const trialSlotWrite = z
  .object({
    id: z.string().min(1).max(40),
    active: z.boolean(),
    days: z.array(z.enum(WEEKDAYS)).min(1).max(7),
    start: z.string().regex(HHMM),
    durationMinutes: z.number().int().min(15).max(240),
    mode: z.enum(TEACHING_MODES),
    venueKey: z.string().min(1).max(200).nullable(),
    sportId: z.string().min(1),
    capacity: z.number().int().min(1).max(100),
    price: z.number().int().min(0).max(100_000),
    ageGroups: z.array(z.enum(AGE_GROUPS)).min(1).max(AGE_GROUPS.length),
    skillLevels: z.array(z.enum(SKILL_LEVELS)).max(SKILL_LEVELS.length),
    validFrom: z.string().regex(YMD).nullable(),
    validUntil: z.string().regex(YMD).nullable(),
    note: z.string().max(300).nullable(),
    cancelledDates: z.array(z.string().regex(YMD)).max(200),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
  })
  .strict();

const coachFields = {
  status: z.enum(Object.values(COACH_STATUS)),
  source: z.enum(Object.values(COACH_SOURCE)),
  createdBy: z.string().min(1).nullable(),
  uid: z.string().min(1).nullable(),
  email: z.email(),
  phone: z.string().regex(/^\+91[6-9]\d{9}$/),
  name: z.string().min(1).max(80),
  photoUrl: z.url().nullable(),
  photoPath: z.string().min(1).nullable(),
  gender: z.enum(GENDERS),
  sportIds: z.array(z.string().min(1)).min(1).max(10),
  experienceYears: z.number().int().min(0).max(60),
  bio: z.string().max(1000),
  languages: z.array(z.string().min(1).max(30)).min(1).max(10),
  ageGroups: z.array(z.enum(AGE_GROUPS)).min(1),
  modes: z.array(z.enum(TEACHING_MODES)).min(1),
  cityId: z.string().min(1),
  area: z.string().min(1).max(60),
  venues: z.array(venueWrite).max(10),
  homeWholeCity: z.boolean(),
  homeAreas: z.array(z.string().min(1).max(60)).max(30),
  prices: z.array(priceWrite).min(1).max(10),
  startingPrice: z.number().int().positive(),
  availability: z
    .array(
      z
        .object({
          day: z.enum(WEEKDAYS),
          start: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
          end: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
        })
        .strict(),
    )
    .max(28),
  trialSlots: z.array(trialSlotWrite).max(TRIAL_SLOT_LIMIT),
  featured: z.boolean(),
  featuredRank: z.number().int().min(0).nullable(),
  idType: z.enum(ID_TYPES),
  idLast4: z.string().regex(/^[A-Z0-9]{4}$/),
  idDocPath: z.string().min(1).nullable(),
  idDocUploadedAt: z.date().nullable(),
  idDocDeleteAfter: z.date().nullable(),
  idDocDeletedAt: z.date().nullable(),
  consentAt: z.date().nullable(),
  verifiedBy: z.string().min(1).nullable(),
  verifiedAt: z.date().nullable(),
  approvedAt: z.date().nullable(),
  rejectionReason: z.string().max(500).nullable(),
  suspendedReason: z.string().max(500).nullable(),
};

export const coachWriteSchema = z.object(coachFields).strict();
export const coachUpdateSchema = z.object(coachFields).partial().strict();

export const sportWriteSchema = z
  .object({
    name: z.string().min(1).max(40),
    active: z.boolean(),
    order: z.number().int().min(0).max(10_000),
  })
  .strict();
export const sportUpdateSchema = sportWriteSchema.partial().strict();

export const cityWriteSchema = z
  .object({
    name: z.string().min(1).max(60),
    areas: z.array(z.string().min(1).max(60)),
    aliases: z.array(z.string().min(1).max(60)),
  })
  .strict();

export const idDocAccessWriteSchema = z
  .object({
    coachId: z.string().min(1),
    adminUid: z.string().min(1),
    action: z.enum(Object.values(ID_DOC_ACCESS)),
  })
  .strict();
