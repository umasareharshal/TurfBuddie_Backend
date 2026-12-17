/**
 * Fill My Squad: players list themselves as available, captains short of players find them.
 *
 *   squadListings/{listingId}   one document per "I'm available to play" listing
 *   users/{uid}.squadStats      the player's reliability: { played, noShows, ratingSum, ratingCount }
 *
 * Lifecycle:
 *
 *   active --captain picks--> picked --captain reports after the start--> closed (outcome played | no_show)
 *      \--player removes it--> closed (no outcome)
 *   An active listing disappears from browsing once `expiresAt` (= availableTo) has passed.
 *
 * Rules live here as pure functions so they can be tested without Firestore.
 */
import { z } from 'zod';

import { fields } from '#src/core/db/fields.js';

export const LISTING_STATUS = Object.freeze({
  ACTIVE: 'active',
  PICKED: 'picked',
  CLOSED: 'closed',
});

export const OUTCOME = Object.freeze({ PLAYED: 'played', NO_SHOW: 'no_show' });

export const SQUAD_SKILL_LEVELS = Object.freeze(['beginner', 'intermediate', 'pro']);

/** How far ahead a player can list themselves. */
export const MAX_DAYS_AHEAD = 7;
/** Longest availability window of one listing. */
export const MAX_WINDOW_HOURS = 12;

const HOUR_MS = 60 * 60 * 1000;

const listingReadSchema = z.object({
  userId: fields.string(),
  name: fields.string(),
  phone: fields.string(),
  sport: fields.string(),
  city: fields.string(),
  area: fields.string(),
  availableFrom: fields.date(),
  availableTo: fields.date(),
  skillLevel: fields.lower(),
  position: fields.string(),
  note: fields.string(),
  status: fields.lower(),
  pickedBy: fields.string(),
  pickedByName: fields.string(),
  pickedAt: fields.date(),
  outcome: fields.lower(),
  rating: fields.number(),
  reportedAt: fields.date(),
  expiresAt: fields.date(),
  createdAt: fields.date(),
  updatedAt: fields.date(),
});

export const normalizeListing = (data) => listingReadSchema.parse(data);

const listingFields = {
  userId: z.string().min(1),
  name: z.string().min(1).max(80),
  phone: z.string().regex(/^\+\d{10,15}$/),
  sport: z.string().min(1).max(40),
  city: z.string().min(1).max(60),
  area: z.string().max(60).nullable(),
  availableFrom: z.date(),
  availableTo: z.date(),
  skillLevel: z.enum(SQUAD_SKILL_LEVELS),
  position: z.string().max(40).nullable(),
  note: z.string().max(200).nullable(),
  status: z.enum(Object.values(LISTING_STATUS)),
  pickedBy: z.string().min(1).nullable(),
  pickedByName: z.string().max(80).nullable(),
  pickedAt: z.date().nullable(),
  outcome: z.enum(Object.values(OUTCOME)).nullable(),
  rating: z.number().int().min(1).max(5).nullable(),
  reportedAt: z.date().nullable(),
  expiresAt: z.date(),
};

export const listingWriteSchema = z.object(listingFields).strict();
export const listingUpdateSchema = z.object(listingFields).partial().strict();

/** `users/{uid}.squadStats`, stored whole (read, changed, written in one transaction). */
export const squadStatsSchema = z
  .object({
    played: z.number().int().min(0),
    noShows: z.number().int().min(0),
    ratingSum: z.number().int().min(0),
    ratingCount: z.number().int().min(0),
  })
  .strict();

export const EMPTY_STATS = Object.freeze({ played: 0, noShows: 0, ratingSum: 0, ratingCount: 0 });

/** Stored stats with missing or broken numbers treated as 0. */
export function readStats(raw) {
  const num = (v) => (Number.isInteger(v) && v >= 0 ? v : 0);
  return {
    played: num(raw?.played),
    noShows: num(raw?.noShows),
    ratingSum: num(raw?.ratingSum),
    ratingCount: num(raw?.ratingCount),
  };
}

/** Stats after one reported game. */
export function applyOutcome(stats, outcome, rating) {
  const next = { ...readStats(stats) };
  if (outcome === OUTCOME.PLAYED) {
    next.played += 1;
    if (rating) {
      next.ratingSum += rating;
      next.ratingCount += 1;
    }
  } else {
    next.noShows += 1;
  }
  return next;
}

/** What other players see: games played, no-shows and the average rating (1 decimal). */
export function reliabilityOf(stats) {
  const s = readStats(stats);
  return {
    played: s.played,
    noShows: s.noShows,
    avgRating: s.ratingCount ? Math.round((s.ratingSum / s.ratingCount) * 10) / 10 : null,
    ratingCount: s.ratingCount,
  };
}

/** Problem with a new listing's time window, or null. */
export function windowProblem(from, to, now) {
  if (!from || !to) return 'Enter a real date and time';
  if (to <= from) return 'End time must be after the start time';
  if (to <= now) return 'This time has already passed';
  if (to - from > MAX_WINDOW_HOURS * HOUR_MS) {
    return `A listing can cover at most ${MAX_WINDOW_HOURS} hours`;
  }
  if (from - now > MAX_DAYS_AHEAD * 24 * HOUR_MS) {
    return `You can list yourself at most ${MAX_DAYS_AHEAD} days ahead`;
  }
  return null;
}

/** Active and not expired: shown when browsing, counts towards "one per sport". */
export const isOpen = (listing, now) =>
  listing.status === LISTING_STATUS.ACTIVE && Boolean(listing.expiresAt) && listing.expiresAt > now;

/** Same text (sport, city), compared case- and space-insensitively. */
export const sameText = (a, b) =>
  String(a ?? '')
    .trim()
    .toLowerCase() ===
  String(b ?? '')
    .trim()
    .toLowerCase();

/** "+919876543210" -> "https://wa.me/919876543210" */
export const whatsappLink = (phone) => (phone ? `https://wa.me/${phone.replace(/\D/g, '')}` : null);
