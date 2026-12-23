import { z } from 'zod';

import { fields } from '#src/core/db/fields.js';
import { firstPresent } from '#src/core/db/values.js';

export const TOURNAMENT_STATUS = Object.freeze({
  UPCOMING: 'upcoming',
  REGISTRATION_OPEN: 'registration_open',
  ONGOING: 'ongoing',
  COMPLETED: 'completed',
});

export const SPORTS = Object.freeze(['cricket', 'football', 'badminton', 'tennis', 'pickleball']);

/**
 * `pendingRegistrations/{registrationId}` is the registration record. registrationId = its
 * payment's id on the payments platform (older documents: the Razorpay order id). It is kept:
 * pending -> registered (teamId set), refunded, or expired (never paid).
 * Documents written before registrations had an owner have no `userUid` and no `status`.
 */
export const REGISTRATION_STATUS = Object.freeze({
  PENDING: 'pending',
  REGISTERED: 'registered',
  REFUNDED: 'refunded',
  EXPIRED: 'expired',
});

/** Refund progress of a "refunded" registration (`refundStatus`; older documents have none). */
export const REFUND_PROGRESS = Object.freeze({
  PENDING: 'pending', // requested, money not back yet
  PROCESSED: 'processed', // money sent back
  FAILED: 'failed', // the gateway refused; an admin refunds by hand
});

/** Organizing body and its year-to-date figures (POST /api/tournaments `org`). */
export const orgSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    type: z.string().trim().min(1).max(60).optional(),
    registrationNumber: z.string().trim().min(1).max(60).optional(),
    contactEmail: z.email().max(200).optional(),
    ytd: z
      .object({
        fiscalYear: z.string().trim().min(1).max(20).optional(),
        tournamentsHostedYtd: z.number().int().nonnegative().optional(),
        teamsRegisteredYtd: z.number().int().nonnegative().optional(),
        grossRevenueYtd: z.number().nonnegative().optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

const tournamentReadSchema = z.object({
  name: fields.string(),
  description: fields.string(),
  image: fields.string(),
  sport: fields.lower(),
  venue: fields.string(),
  rules: fields.string(),
  organizer: fields.string(),
  organizerDetails: fields.map(),
  teamSize: fields.number(),
  maxTeams: fields.number(),
  registeredTeams: fields.number(),
  holds: fields.map(), // seats held while being paid (tournament-seats.js)
  registrationFee: fields.number(),
  prizePool: fields.number(),
  status: fields.lower(),
  org: fields.map(),
  turfId: fields.string(), // the turf it is played at (optional; set by the admin)
  ownerId: fields.string(), // that turf's owner, told of every registration
  startDate: fields.date(),
  endDate: fields.date(),
  createdAt: fields.date(),
});

export const normalizeTournament = (data) => tournamentReadSchema.parse(data);

/** Players are `{ name, phone }`, `{ name, Phone }` (old) or a plain name string (pending). */
const players = () =>
  fields
    .array()
    .transform((list) =>
      list.map((p) =>
        typeof p === 'string'
          ? { name: p, phone: null }
          : { name: p?.name ?? null, phone: firstPresent(p?.phone, p?.Phone) },
      ),
    );

const teamReadSchema = z.object({
  tournamentId: fields.string(),
  teamName: fields.string(),
  captainName: fields.string(),
  captainPhone: fields.string(),
  registeredBy: fields.string(),
  amount: fields.number(),
  players: players(),
  createdAt: fields.date(),
  registeredAt: fields.date(),
});

export const normalizeTeam = (data) => teamReadSchema.parse(data);

const pendingRegistrationReadSchema = teamReadSchema.extend({
  userUid: fields.string(),
  status: fields.lower(),
  orderId: fields.string(),
  paymentId: fields.string(),
  teamId: fields.string(),
  refundId: fields.string(),
  refundReason: fields.string(),
  refundFailed: fields.boolean(),
  refundStatus: fields.lower(),
  expiresAt: fields.date(), // payment deadline of a pending registration
});

export const normalizePendingRegistration = (data) => pendingRegistrationReadSchema.parse(data);

/** Who runs the tournament (shown on the details page). Only `name` is required. */
export const organizerDetailsWriteSchema = z
  .object({
    name: z.string().trim().min(2).max(100),
    contactPerson: z.string().trim().max(60).optional(),
    phone: z.string().trim().max(20).optional(),
    email: z.email().optional(),
    logo: z.url().optional(),
    website: z.url().optional(),
    about: z.string().trim().max(500).optional(),
  })
  .strict();

export const tournamentWriteSchema = z
  .object({
    name: z.string().trim().min(1),
    description: z.string().trim().min(1),
    image: z.url(),
    sport: z.enum(SPORTS),
    venue: z.string().trim().min(1),
    rules: z.string(),
    organizer: z.string().optional(),
    organizerDetails: organizerDetailsWriteSchema.optional(),
    teamSize: z.number().int().positive(),
    maxTeams: z.number().int().positive(),
    registrationFee: z.number().nonnegative(),
    prizePool: z.number().nonnegative().optional(),
    org: orgSchema.optional(),
    turfId: z.string().min(1).max(128).optional(),
    ownerId: z.string().min(1).max(128).nullable().optional(),
    startDate: z.date(),
    endDate: z.date(),
  })
  .strict()
  .refine((t) => t.endDate >= t.startDate, { message: 'endDate must not be before startDate' });

const playerWriteSchema = z.object({ name: z.string().trim().min(1), phone: z.string() }).strict();

export const teamWriteSchema = z
  .object({
    tournamentId: z.string().min(1),
    teamName: z.string().trim().min(1),
    captainName: z.string().trim().min(1),
    captainPhone: z.string().min(1),
    registeredBy: z.string().min(1).optional(), // uid of the logged-in user who registered
    amount: z.number().nonnegative(),
    players: z.array(playerWriteSchema),
    userUid: z.string().min(1).optional(), // who registered (from the login token)
    orderId: z.string().optional(), // Razorpay order and payment of the registration fee
    paymentId: z.string().optional(),
  })
  .strict();

/** `pendingRegistrations` documents: a team plus when its unpaid hold ends. */
export const pendingRegistrationWriteSchema = teamWriteSchema
  .extend({ expiresAt: z.iso.datetime().optional() })
  .strict();
