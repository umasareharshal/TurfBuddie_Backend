import { Router } from 'express';

import { legacyErrors, legacyRoute } from '#src/core/http/legacy.js';
import { appCheck } from '#src/middlewares/app-check.js';
import { requireAdmin } from '#src/middlewares/auth.js';

import { ownersRepository } from './owners.repository.js';

/** GET /api/owners (admin): owner picker for the admin turf form. */
async function listOwners(_req, res) {
  const owners = await ownersRepository.list();
  res.json({
    owners: owners.map((o) => ({ uid: o.id, name: o.name || 'Unknown', email: o.email || '' })),
  });
}

/** Mounted at /api/owners. */
export const ownerRoutes = Router();

ownerRoutes.use(legacyErrors, appCheck());

ownerRoutes.get('/', requireAdmin(), legacyRoute(listOwners, 'Failed to fetch owners'));
