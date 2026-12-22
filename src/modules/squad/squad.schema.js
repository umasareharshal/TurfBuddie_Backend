import { z } from 'zod';

import { DATE_RE, TIME_RE } from '#src/modules/coaching/trial-time.js';

import { INVITE_STATUS } from './invite.model.js';
import { OUTCOME, SQUAD_SKILL_LEVELS } from './listing.model.js';

const dateField = z
  .string({ error: 'Date is required (YYYY-MM-DD)' })
  .trim()
  .regex(DATE_RE, 'Date must be YYYY-MM-DD');
const timeField = (label) =>
  z
    .string({ error: `${label} is required (HH:mm)` })
    .trim()
    .regex(TIME_RE, `${label} must be HH:mm (24-hour, India time)`);

const text = (label, min, max) =>
  z
    .string({ error: `${label} is required` })
    .trim()
    .min(min, `${label} must be at least ${min} characters`)
    .max(max, `${label} must be at most ${max} characters`);

const blank = (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v);
const optionalText = (label, max) => z.preprocess(blank, text(label, 1, max).optional());

/** POST /api/squad/listings: times are India time on `date`; `to` must be after `from`. */
export const createListingBody = z
  .object({
    sport: text('Sport', 2, 40),
    city: text('City', 2, 60),
    area: optionalText('Area', 60),
    date: dateField,
    from: timeField('Start time'),
    to: timeField('End time'),
    skillLevel: z.enum(SQUAD_SKILL_LEVELS, {
      error: 'Skill level must be beginner, intermediate or pro',
    }),
    position: optionalText('Position', 40),
    note: optionalText('Note', 200),
  })
  .strict();

export const browseQuery = z.object({
  sport: z.preprocess(blank, z.string().trim().max(40).optional()),
  city: z.preprocess(blank, z.string().trim().max(60).optional()),
  date: z.preprocess(blank, dateField.optional()),
});

export const listingIdParams = z.object({ listingId: z.string().trim().min(1).max(128) });

export const outcomeBody = z
  .object({
    outcome: z.enum(Object.values(OUTCOME), { error: 'outcome must be played or no_show' }),
    rating: z
      .number({ error: 'Rating must be a number from 1 to 5' })
      .int('Rating must be a whole number')
      .min(1, 'Rating must be from 1 to 5')
      .max(5, 'Rating must be from 1 to 5')
      .optional(),
  })
  .strict();

/** POST /api/squad/listings/:listingId/invite (body optional): a short note to the player. */
export const inviteBody = z
  .object({ message: optionalText('Message', 200) })
  .strict()
  .default({});

export const inviteIdParams = z.object({ inviteId: z.string().trim().min(1).max(260) });

const inviteStatus = (fallback) =>
  z.preprocess(
    blank,
    z
      .enum([...Object.values(INVITE_STATUS), 'all'], {
        error: `status must be one of ${[...Object.values(INVITE_STATUS), 'all'].join(', ')}`,
      })
      .default(fallback),
  );

/** GET /api/squad/invites/incoming?status= (default pending) */
export const incomingInvitesQuery = z.object({ status: inviteStatus(INVITE_STATUS.PENDING) });

/** GET /api/squad/invites/sent?status= (default all) */
export const sentInvitesQuery = z.object({ status: inviteStatus('all') });
