import { Router } from 'express';

import { legacyErrors, legacyRoute } from '#src/core/http/legacy.js';
import { appCheck } from '#src/middlewares/app-check.js';
import { requireAdmin } from '#src/middlewares/auth.js';
import { validate } from '#src/middlewares/validate.js';

import { createOwnerBody, resetPasswordBody, uidParams } from './admin.schema.js';
import { adminService } from './admin.service.js';

/** Mounted at /api/admin. Every route requires the `admin: true` claim. */
export const adminRoutes = Router();

adminRoutes.use(legacyErrors, appCheck(), requireAdmin());

adminRoutes.get(
  '/owners',
  legacyRoute(async (_req, res) => {
    res.json({ owners: await adminService.listOwners() });
  }, 'Failed to fetch owners'),
);

adminRoutes.post(
  '/owners',
  validate({ body: createOwnerBody }, { message: 'Invalid input', firstIssueMessage: true }),
  legacyRoute(async (req, res) => {
    res.status(201).json({ owner: await adminService.createOwner(req.body) });
  }, 'Failed to save owner profile'),
);

adminRoutes.get(
  '/users',
  legacyRoute(async (_req, res) => {
    res.json({ users: await adminService.listAllUsers() });
  }, 'Failed to fetch users'),
);

adminRoutes.get(
  '/users/:uid/bookings',
  validate({ params: uidParams }, { message: 'User ID required' }),
  legacyRoute(async (req, res) => {
    res.json(await adminService.userBookings(req.params.uid));
  }, 'Failed to fetch bookings'),
);

adminRoutes.post(
  '/users/:uid/reset-password',
  validate(
    { params: uidParams, body: resetPasswordBody },
    { message: 'Password must be at least 6 characters', firstIssueMessage: true },
  ),
  legacyRoute(async (req, res) => {
    await adminService.resetPassword(req.params.uid, req.body.password);
    res.json({ success: true });
  }, 'Failed to reset password'),
);
