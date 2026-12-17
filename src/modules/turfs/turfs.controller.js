import { turfsService } from './turfs.service.js';

export const turfsController = {
  /** GET /api/turfs (admin) */
  async list(_req, res) {
    res.json({ turfs: await turfsService.listWithOwnerNames() });
  },

  /** GET /api/turfs/browse */
  async browse(_req, res) {
    res.json({ turfs: await turfsService.browse() });
  },

  /** GET /api/turfs/popular */
  async popular(_req, res) {
    res.json({ turfs: await turfsService.popular() });
  },

  /** GET /api/turfs/:turfId/public */
  async getPublic(req, res) {
    res.json({ turf: await turfsService.getPublic(req.params.turfId) });
  },

  /** GET /api/turfs/:turfId (admin) */
  async getById(req, res) {
    res.json({ turf: await turfsService.getWithOwnerName(req.params.turfId) });
  },

  /** POST /api/turfs (admin, multipart with optional `image`) */
  async create(req, res) {
    res.status(201).json({ turf: await turfsService.createTurf(req.body, req.file, req.log) });
  },

  /** PUT /api/turfs/:turfId (admin, multipart with optional `image`) */
  async update(req, res) {
    res.json({
      turf: await turfsService.updateTurf(req.params.turfId, req.body, req.file, req.log),
    });
  },

  /** GET /api/turfs/:turfId/bookings?date=YYYY-MM-DD */
  async bookingsOnDate(req, res) {
    res.json(await turfsService.bookedSlotsOn(req.params.turfId, req.query.date));
  },
};
