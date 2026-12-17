import { NotFoundError } from '#src/core/errors/index.js';

import { heldSeats, seatsLeft } from './tournament-seats.js';
import { tournamentsRepository } from './tournaments.repository.js';

/** Removes phone numbers from a stored player list ({ phone } / { Phone } / plain strings). */
function withoutPlayerPhones(players) {
  if (!Array.isArray(players)) return players;
  return players.map((p) => {
    if (!p || typeof p !== 'object') return p;
    const { phone: _phone, Phone: _legacyPhone, ...rest } = p;
    return rest;
  });
}

/**
 * A tournament as the API returns it: every stored field (rules, prizePool, org, ...) with
 * dates as Date (serialized as ISO strings), without the internal seat holds. Seats:
 *   registeredTeams  paid teams
 *   heldTeams        registrations being paid right now (their seats are held)
 *   slotsLeft        maxTeams - registeredTeams - heldTeams: what the app shows as "slots
 *                    left" (0 = full; registering answers "Tournament is full")
 */
export function toTournamentView(t, now = new Date()) {
  const { holds: _holds, ...stored } = t.raw;
  return {
    ...stored,
    registeredTeams: t.registeredTeams ?? 0,
    heldTeams: heldSeats(t, now),
    slotsLeft: seatsLeft(t, now),
    id: t.id,
    startDate: t.startDate,
    endDate: t.endDate,
    createdAt: t.createdAt,
  };
}

export const tournamentsService = {
  /** Newest 20 tournaments. */
  async list() {
    return (await tournamentsRepository.list()).map((t) => toTournamentView(t));
  },

  /** One tournament (details page, shared links), same fields as a list item. */
  async getById(tournamentId) {
    const tournament = await tournamentsRepository.findById(tournamentId);
    if (!tournament) throw new NotFoundError('Tournament not found');
    return toTournamentView(tournament);
  },

  /** @returns {Promise<string>} new tournament id */
  async create(data) {
    // Old clients read `organizer` (a name): keep it filled when only the details are sent.
    const organizer = data.organizer || data.organizerDetails?.name;
    return tournamentsRepository.create({ ...data, ...(organizer && { organizer }) });
  },

  /**
   * Teams of a tournament, newest first. Phone numbers are only included for admins
   * (the old route returned them to everyone).
   */
  async listTeams(tournamentId, { includeContactDetails = false } = {}) {
    const teams = await tournamentsRepository.listTeams(tournamentId);
    return teams.map((team) => {
      const base = {
        id: team.id,
        teamName: team.raw.teamName,
        captainName: team.raw.captainName,
        players: team.raw.players,
        registeredAt: team.registeredAt,
      };
      if (includeContactDetails) return { ...base, captainPhone: team.raw.captainPhone };
      return { ...base, players: withoutPlayerPhones(team.raw.players) };
    });
  },
};
