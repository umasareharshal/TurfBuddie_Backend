/**
 * Request validation for coaching endpoints.
 *
 * Multipart endpoints (application, admin create) send the profile as JSON in a text field
 * named `data`, next to the files (`photo`, `idDocument`):
 *   data={"name":"Rohan K.","sportIds":["cricket"], ...}
 */
import { z } from 'zod';

import { toIndianMobileE164 } from '#src/modules/users/phone.js';

import {
  AGE_GROUPS,
  COACH_STATUS,
  GENDERS,
  ID_TYPES,
  PRICE_FORMATS,
  TEACHING_MODES,
  VENUE_TYPES,
  cleanName,
  uniqueNames,
} from './coaching.model.js';

const text = (min, max, label) =>
  z
    .string({ error: `${label} is required` })
    .trim()
    .min(min, `${label} must be at least ${min} characters`)
    .max(max, `${label} must be at most ${max} characters`);

const uniqueEnumList = (values, label, { min = 1 } = {}) =>
  z
    .array(z.enum(values, { error: `${label}: use ${values.join(', ')}` }))
    .min(min, `Choose at least ${min} ${label.toLowerCase()}`)
    .transform((list) => [...new Set(list)]);

const nameList = (label, { min, max }) =>
  z
    .array(text(2, 60, label))
    .max(max, `At most ${max} ${label.toLowerCase()}`)
    .transform(uniqueNames)
    .refine((list) => list.length >= min, `Add at least ${min} ${label.toLowerCase()}`);

const turfVenue = z
  .object({
    type: z.literal(VENUE_TYPES.TURF),
    turfId: z.string().trim().min(1).max(128),
  })
  .strict();

const otherVenue = z
  .object({
    type: z.literal(VENUE_TYPES.OTHER),
    name: text(2, 100, 'Venue name').transform(cleanName),
    address: z.string().trim().max(200).optional().default(''),
    area: text(2, 60, 'Venue area').transform(cleanName),
  })
  .strict();

const price = z
  .object({
    mode: z.enum(TEACHING_MODES, { error: 'Price mode must be venue or home' }),
    format: z.enum(PRICE_FORMATS, { error: 'Price format must be group or one_to_one' }),
    pricePerMonth: z.coerce
      .number()
      .int('Price must be a whole number of rupees')
      .min(100, 'Price must be at least ₹100 per month')
      .max(1_000_000, 'Price must be at most ₹10,00,000 per month'),
  })
  .strict();

export const phoneField = z
  .string({ error: 'Phone number is required' })
  .transform((value, ctx) => {
    const e164 = toIndianMobileE164(value);
    if (!e164) {
      ctx.addIssue({ code: 'custom', message: 'Enter a valid Indian mobile number' });
      return z.NEVER;
    }
    return e164;
  });

export const emailField = z
  .email({ error: 'Enter a valid email' })
  .max(254)
  .transform((e) => e.toLowerCase());

/** The profile a coach fills in (shared by self-signup, admin create and edits). */
export const profileShape = {
  name: text(2, 80, 'Name').transform(cleanName),
  gender: z.enum(GENDERS, { error: `Gender must be one of: ${GENDERS.join(', ')}` }),
  sportIds: z
    .array(z.string().trim().min(1).max(60))
    .min(1, 'Choose at least one sport')
    .max(10, 'At most 10 sports')
    .transform((ids) => [...new Set(ids)]),
  experienceYears: z.coerce
    .number()
    .int('Years of experience must be a whole number')
    .min(0)
    .max(60, 'Years of experience must be at most 60'),
  bio: z.string().trim().max(1000, 'Bio must be at most 1000 characters').default(''),
  languages: z
    .array(text(2, 30, 'Language'))
    .max(10, 'At most 10 languages')
    .transform(uniqueNames)
    .refine((list) => list.length >= 1, 'Add at least one language'),
  ageGroups: uniqueEnumList(AGE_GROUPS, 'Age groups'),
  modes: uniqueEnumList(TEACHING_MODES, 'Teaching modes'),
  city: text(2, 60, 'City').transform(cleanName),
  area: text(2, 60, 'Area').transform(cleanName),
  venues: z
    .array(z.discriminatedUnion('type', [turfVenue, otherVenue]))
    .max(10, 'At most 10 venues')
    .default([]),
  homeWholeCity: z.boolean().default(false),
  homeAreas: nameList('Home areas', { min: 0, max: 30 }).default([]),
  prices: z.array(price).min(1, 'Add at least one price').max(10, 'At most 10 prices'),
};

/** Rules that involve several fields: what is offered must match how prices are set. */
export function checkProfile(p, ctx) {
  const issue = (path, message) => ctx.addIssue({ code: 'custom', path, message });
  const venue = p.modes.includes('venue');
  const home = p.modes.includes('home');

  if (venue && p.venues.length === 0) issue(['venues'], 'Add at least one venue');
  if (!venue && p.venues.length > 0) issue(['venues'], 'Venues are only for venue coaching');
  const turfIds = p.venues.filter((v) => v.type === VENUE_TYPES.TURF).map((v) => v.turfId);
  if (new Set(turfIds).size !== turfIds.length) issue(['venues'], 'A turf is listed twice');

  if (home && !p.homeWholeCity && p.homeAreas.length === 0) {
    issue(['homeAreas'], 'Add the areas covered for @Home coaching, or set homeWholeCity');
  }
  if (!home && (p.homeWholeCity || p.homeAreas.length > 0)) {
    issue(['homeAreas'], 'Home areas are only for @Home coaching');
  }

  const seen = new Set();
  for (const [i, pr] of p.prices.entries()) {
    if (!p.modes.includes(pr.mode)) {
      issue(['prices', i, 'mode'], `Price for ${pr.mode} coaching, which is not offered`);
    }
    const key = `${pr.mode}:${pr.format}`;
    if (seen.has(key)) issue(['prices', i], `Two prices for ${pr.mode} ${pr.format}`);
    seen.add(key);
  }
  for (const mode of p.modes) {
    if (!p.prices.some((pr) => pr.mode === mode)) issue(['prices'], `Add a price for ${mode}`);
  }
}

export const profileSchema = z.object(profileShape).strict().superRefine(checkProfile);

/**
 * The same fields without defaults, for PATCH bodies: a partial schema would otherwise fill
 * in defaults (bio: '', venues: []) for fields that were not sent and overwrite stored data.
 */
const patchShape = Object.fromEntries(
  Object.entries(profileShape).map(([key, schema]) => [
    key,
    schema instanceof z.ZodDefault ? schema.unwrap() : schema,
  ]),
);

const idFields = {
  idType: z.enum(ID_TYPES, { error: `ID type must be one of: ${ID_TYPES.join(', ')}` }),
  idLast4: z
    .string({ error: 'Last 4 characters of the ID number are required' })
    .trim()
    .toUpperCase()
    .regex(/^[A-Z0-9]{4}$/, 'Enter the last 4 letters or digits of the ID number'),
};

/** Parses the JSON `data` text field of a multipart request. */
const jsonData = (schema) =>
  z.object({
    data: z
      .string({ error: 'Send the profile as JSON in the "data" field' })
      .transform((value, ctx) => {
        try {
          return JSON.parse(value);
        } catch {
          ctx.addIssue({ code: 'custom', message: 'The "data" field must be valid JSON' });
          return z.NEVER;
        }
      })
      .pipe(schema),
  });

/** POST /api/coaching/applications (multipart: data + photo + idDocument). */
export const applicationBody = jsonData(
  z
    .object({
      ...profileShape,
      email: emailField,
      phone: phoneField,
      ...idFields,
      consent: z.literal(true, {
        error: 'Please agree to the ID verification terms to continue',
      }),
    })
    .strict()
    .superRefine(checkProfile),
);

/** POST /api/admin/coaches (multipart: data + optional photo + optional idDocument). */
export const adminCreateBody = jsonData(
  z
    .object({
      ...profileShape,
      email: emailField,
      phone: phoneField,
      ...idFields,
      featured: z.boolean().default(false),
      featuredRank: z.number().int().min(0).max(10_000).nullable().default(null),
    })
    .strict()
    .superRefine(checkProfile),
);

const atLeastOne = (body) => Object.keys(body).length > 0;

/** PATCH /api/coaches/me (JSON). The profile is re-checked as a whole after merging. */
export const coachPatchBody = z
  .object({ ...patchShape, phone: phoneField })
  .partial()
  .strict()
  .refine(atLeastOne, 'Send at least one field to change');

/** PATCH /api/admin/coaches/:coachId (JSON). */
export const adminPatchBody = z
  .object({
    ...patchShape,
    phone: phoneField,
    email: emailField,
    ...idFields,
    featured: z.boolean(),
    featuredRank: z.number().int().min(0).max(10_000).nullable(),
  })
  .partial()
  .strict()
  .refine(atLeastOne, 'Send at least one field to change');

export const reasonBody = z.object({ reason: text(3, 500, 'Reason') }).strict();

export const coachIdParams = z.object({ coachId: z.string().trim().min(1).max(128) });

const optionalText = (max) =>
  z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
    z.string().trim().max(max).optional(),
  );

/** GET /api/coaches */
export const listQuery = z.object({
  city: optionalText(60),
  area: optionalText(60),
  sport: optionalText(60),
  mode: z.preprocess((v) => (v === '' ? undefined : v), z.enum(TEACHING_MODES).optional()),
  ageGroup: z.preprocess((v) => (v === '' ? undefined : v), z.enum(AGE_GROUPS).optional()),
  gender: z.preprocess((v) => (v === '' ? undefined : v), z.enum(GENDERS).optional()),
  q: optionalText(60),
  limit: z.coerce.number().int().min(1).max(50).default(20),
  cursor: z.coerce.number().int().min(0).max(100_000).default(0),
});

/** GET /api/admin/coaches */
export const adminListQuery = z.object({
  status: z.preprocess(
    (v) => (v === '' ? undefined : v),
    z.enum(Object.values(COACH_STATUS)).optional(),
  ),
  city: optionalText(60),
  q: optionalText(60),
});

export const sportIdParams = z.object({ sportId: z.string().trim().min(1).max(60) });

export const createSportBody = z
  .object({
    name: text(2, 40, 'Sport name').transform(cleanName),
    order: z.number().int().min(0).max(10_000).default(0),
  })
  .strict();

export const updateSportBody = z
  .object({
    name: text(2, 40, 'Sport name').transform(cleanName),
    active: z.boolean(),
    order: z.number().int().min(0).max(10_000),
  })
  .partial()
  .strict()
  .refine(atLeastOne, 'Send at least one field to change');

export const cityIdParams = z.object({ cityId: z.string().trim().min(1).max(60) });

export const renameCityBody = z
  .object({ name: text(2, 60, 'City name').transform(cleanName) })
  .strict();

export const mergeCityBody = z.object({ intoCityId: z.string().trim().min(1).max(60) }).strict();
