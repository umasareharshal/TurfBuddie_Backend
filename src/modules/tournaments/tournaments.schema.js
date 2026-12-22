import { z } from 'zod';

import { SPORTS, orgSchema, organizerDetailsWriteSchema } from './tournament.model.js';

export const tournamentIdParams = z.object({ id: z.string().trim().min(1) });

/** Body of POST /api/tournaments, as sent by the admin "Create tournament" form. */
export const createTournamentBody = z
  .object({
    name: z.string().trim().min(1),
    description: z.string().trim().min(1),
    image: z.url(),
    sport: z.enum(SPORTS),
    venue: z.string().trim().min(1),
    rules: z.string(),
    organizer: z.string().trim().optional(),
    organizerDetails: organizerDetailsWriteSchema.optional(),
    teamSize: z.coerce.number().int().positive(),
    maxTeams: z.coerce.number().int().positive(),
    registrationFee: z.coerce.number().nonnegative(),
    prizePool: z.coerce.number().nonnegative().optional(),
    org: orgSchema.optional(),
    // The turf it is played at: its owner is notified of every team registration.
    turfId: z.string().trim().min(1).max(128).optional(),
    startDate: z.coerce.date(),
    endDate: z.coerce.date(),
  })
  .refine((t) => t.endDate >= t.startDate, {
    message: 'endDate must not be before startDate',
    path: ['endDate'],
  });

/** PATCH /api/tournaments/:id/turf (admin): link a tournament to the turf it is played at. */
export const linkTurfBody = z
  .object({ turfId: z.string({ error: 'turfId is required' }).trim().min(1).max(128) })
  .strict();

const player = z.union([
  z
    .string()
    .trim()
    .min(1)
    .max(50)
    .transform((name) => ({ name })),
  z.object({ name: z.string().trim().min(1).max(50), phone: z.string().trim().max(20).optional() }),
]);

/** POST /api/tournaments/:id/register-team (players are the teammates besides the captain). */
export const registerTeamBody = z.object({
  teamName: z.string().trim().min(1).max(60),
  captainName: z.string().trim().min(1).max(50),
  captainPhone: z.string().trim().min(1).max(20),
  players: z.array(player).min(1).max(50),
});

export const registrationIdParams = z.object({ registrationId: z.string().trim().min(1).max(128) });
