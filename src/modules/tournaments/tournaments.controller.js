import { tournamentsService } from './tournaments.service.js';

export const tournamentsController = {
  /** GET /api/tournaments */
  async list(_req, res) {
    res.json({ tournaments: await tournamentsService.list() });
  },

  /** GET /api/tournaments/:id */
  async getById(req, res) {
    res.json({ tournament: await tournamentsService.getById(req.params.id) });
  },

  /** POST /api/tournaments (admin) */
  async create(req, res) {
    const tournamentId = await tournamentsService.create(req.body);
    res.status(201).json({ tournamentId });
  },

  /** PATCH /api/tournaments/:id/turf (admin) { turfId } */
  async linkTurf(req, res) {
    res.json(await tournamentsService.linkTurf(req.params.id, req.body.turfId));
  },

  /** GET /api/tournaments/:id/teams. Admins also get phone numbers. */
  async listTeams(req, res) {
    const teams = await tournamentsService.listTeams(req.params.id, {
      includeContactDetails: req.auth?.isAdmin === true,
    });
    res.json(teams);
  },
};
