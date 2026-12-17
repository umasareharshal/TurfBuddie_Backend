import { Router } from 'express';

import { sendCreated, sendSuccess } from '#src/core/http/api-response.js';
import { appCheck } from '#src/middlewares/app-check.js';
import { requireAdmin, requireRole } from '#src/middlewares/auth.js';
import { ipRateLimit } from '#src/middlewares/rate-limit.js';
import { IMAGE_TYPES, PDF_TYPE, fileUploads } from '#src/middlewares/upload.js';
import { validate } from '#src/middlewares/validate.js';

import { coachesService } from './coaches.service.js';
import { availabilityBody } from './trials.schema.js';
import { registerPlanAdminRoutes } from './plans.routes.js';
import { registerTrialAdminRoutes, registerTrialSlotAdminRoutes } from './trials.routes.js';
import { trialsService } from './trials.service.js';
import { coachingCatalog } from './coaching-catalog.service.js';
import {
  adminCreateBody,
  adminListQuery,
  adminPatchBody,
  applicationBody,
  cityIdParams,
  coachIdParams,
  coachPatchBody,
  createSportBody,
  listQuery,
  mergeCityBody,
  reasonBody,
  renameCityBody,
  sportIdParams,
  updateSportBody,
} from './coaching.schema.js';

const firstIssue = { firstIssueMessage: true };

const profileFiles = fileUploads({
  photo: { types: IMAGE_TYPES, label: 'Photo' },
  idDocument: { types: [...IMAGE_TYPES, PDF_TYPE], label: 'ID document' },
});
const photoFile = fileUploads({ photo: { types: IMAGE_TYPES, label: 'Photo' } });
const idDocumentFile = fileUploads({
  idDocument: { types: [...IMAGE_TYPES, PDF_TYPE], label: 'ID document' },
});

// ---------------------------------------------------------------------------------------------
// /api/coaching (public)
// ---------------------------------------------------------------------------------------------

export const coachingRoutes = Router();

coachingRoutes.use(appCheck());

// GET /api/coaching/sports -> { sports: [{ id, name }] } active sports, for the filter chips
coachingRoutes.get('/sports', async (_req, res) => {
  const sports = await coachingCatalog.listSports({ activeOnly: true });
  sendSuccess(res, { sports: sports.map(({ id, name }) => ({ id, name })) });
});

// GET /api/coaching/cities -> { cities: [{ id, name, areas }] } cities with approved coaches
coachingRoutes.get('/cities', async (_req, res) => {
  sendSuccess(res, { cities: await coachingCatalog.listPublicCities() });
});

// GET /api/coaching/filters -> values for the GET /api/coaches query parameters
// { sport, mode, ageGroup, gender } (cities and areas: GET /api/coaching/cities)
coachingRoutes.get('/filters', async (_req, res) => {
  sendSuccess(res, await coachingCatalog.listFilterValues());
});

// POST /api/coaching/applications  multipart: data (JSON) + photo + idDocument
coachingRoutes.post(
  '/applications',
  ipRateLimit({
    windowMs: 60 * 60 * 1000,
    limit: 5,
    message: 'Too many applications from this network. Please try again later.',
  }),
  profileFiles,
  validate({ body: applicationBody }, firstIssue),
  async (req, res) => {
    sendCreated(res, await coachesService.apply(req.body.data, req.files, req.log));
  },
);

// ---------------------------------------------------------------------------------------------
// /api/coaches (public list and profiles; /me for the logged-in coach)
// ---------------------------------------------------------------------------------------------

export const coachRoutes = Router();

coachRoutes.use(appCheck());

// GET /api/coaches?city=&area=&sport=&mode=&ageGroup=&gender=&q=&limit=&cursor=
coachRoutes.get('/', validate({ query: listQuery }, firstIssue), async (req, res) => {
  const { coaches, total, nextCursor } = await coachesService.list(req.query);
  sendSuccess(res, { coaches }, 200, { total, nextCursor });
});

// GET /api/coaches/me (coach)
coachRoutes.get('/me', requireRole('coach'), async (req, res) => {
  sendSuccess(res, { coach: await coachesService.getOwn(req.auth.uid) });
});

// PATCH /api/coaches/me (coach) JSON: any profile field, phone
coachRoutes.patch(
  '/me',
  requireRole('coach'),
  validate({ body: coachPatchBody }, firstIssue),
  async (req, res) => {
    sendSuccess(res, { coach: await coachesService.updateOwn(req.auth.uid, req.body) });
  },
);

// PUT /api/coaches/me/photo (coach) multipart: photo
coachRoutes.put('/me/photo', requireRole('coach'), photoFile, async (req, res) => {
  const coach = await coachesService.replaceOwnPhoto(req.auth.uid, req.files.photo, req.log);
  sendSuccess(res, { coach });
});

// GET /api/coaches/:coachId (public profile of an approved coach)
coachRoutes.get('/:coachId', validate({ params: coachIdParams }), async (req, res) => {
  sendSuccess(res, { coach: await coachesService.getPublic(req.params.coachId) });
});

// ---------------------------------------------------------------------------------------------
// /api/admin/coaches (admin)
// ---------------------------------------------------------------------------------------------

export const coachAdminRoutes = Router();

coachAdminRoutes.use(appCheck(), requireAdmin());

coachAdminRoutes.get('/', validate({ query: adminListQuery }, firstIssue), async (req, res) => {
  sendSuccess(res, { coaches: await coachesService.adminList(req.query) });
});

coachAdminRoutes.post(
  '/',
  profileFiles,
  validate({ body: adminCreateBody }, firstIssue),
  async (req, res) => {
    sendCreated(
      res,
      await coachesService.adminCreate(req.body.data, req.files, req.auth.uid, req.log),
    );
  },
);

coachAdminRoutes.get('/:coachId', validate({ params: coachIdParams }), async (req, res) => {
  sendSuccess(res, await coachesService.adminGet(req.params.coachId));
});

coachAdminRoutes.patch(
  '/:coachId',
  validate({ params: coachIdParams, body: adminPatchBody }, firstIssue),
  async (req, res) => {
    sendSuccess(res, await coachesService.adminUpdate(req.params.coachId, req.body));
  },
);

coachAdminRoutes.put(
  '/:coachId/photo',
  validate({ params: coachIdParams }),
  photoFile,
  async (req, res) => {
    sendSuccess(
      res,
      await coachesService.adminReplacePhoto(req.params.coachId, req.files.photo, req.log),
    );
  },
);

// GET /api/admin/coaches/:coachId/id-document -> { url, expiresAt } (link valid 10 minutes)
coachAdminRoutes.get(
  '/:coachId/id-document',
  validate({ params: coachIdParams }),
  async (req, res) => {
    sendSuccess(res, await coachesService.adminIdDocumentLink(req.params.coachId, req.auth.uid));
  },
);

coachAdminRoutes.put(
  '/:coachId/id-document',
  validate({ params: coachIdParams }),
  idDocumentFile,
  async (req, res) => {
    sendSuccess(
      res,
      await coachesService.adminReplaceIdDocument(
        req.params.coachId,
        req.files.idDocument,
        req.auth.uid,
        req.log,
      ),
    );
  },
);

// PUT /api/admin/coaches/:coachId/availability { availability: [{ day, start, end }] } (IST):
// weekly working hours, for one-to-one plan classes (the coach can set them too)
coachAdminRoutes.put(
  '/:coachId/availability',
  validate({ params: coachIdParams, body: availabilityBody }, firstIssue),
  async (req, res) => {
    await trialsService.setAvailability(req.params.coachId, req.body.availability);
    sendSuccess(res, await coachesService.adminGet(req.params.coachId));
  },
);

coachAdminRoutes.post(
  '/:coachId/approve',
  validate({ params: coachIdParams }),
  async (req, res) => {
    sendSuccess(res, await coachesService.approve(req.params.coachId, req.auth.uid, req.log));
  },
);

coachAdminRoutes.post(
  '/:coachId/reject',
  validate({ params: coachIdParams, body: reasonBody }, firstIssue),
  async (req, res) => {
    sendSuccess(res, await coachesService.reject(req.params.coachId, req.body.reason, req.log));
  },
);

coachAdminRoutes.post(
  '/:coachId/suspend',
  validate({ params: coachIdParams, body: reasonBody }, firstIssue),
  async (req, res) => {
    sendSuccess(res, await coachesService.suspend(req.params.coachId, req.body.reason, req.log));
  },
);

coachAdminRoutes.post(
  '/:coachId/reinstate',
  validate({ params: coachIdParams }),
  async (req, res) => {
    sendSuccess(res, await coachesService.reinstate(req.params.coachId, req.log));
  },
);

coachAdminRoutes.post(
  '/:coachId/send-password-link',
  validate({ params: coachIdParams }),
  async (req, res) => {
    sendSuccess(res, await coachesService.sendPasswordLink(req.params.coachId, req.log));
  },
);

// ---------------------------------------------------------------------------------------------
// /api/admin/coaching (admin): sports and cities
// ---------------------------------------------------------------------------------------------

export const coachingAdminRoutes = Router();

coachingAdminRoutes.use(appCheck(), requireAdmin());

coachingAdminRoutes.get('/sports', async (_req, res) => {
  sendSuccess(res, { sports: await coachingCatalog.listSports() });
});

coachingAdminRoutes.post(
  '/sports',
  validate({ body: createSportBody }, firstIssue),
  async (req, res) => {
    sendCreated(res, { sport: await coachingCatalog.createSport(req.body) });
  },
);

coachingAdminRoutes.patch(
  '/sports/:sportId',
  validate({ params: sportIdParams, body: updateSportBody }, firstIssue),
  async (req, res) => {
    sendSuccess(res, {
      sport: await coachingCatalog.updateSport(req.params.sportId, req.body),
    });
  },
);

coachingAdminRoutes.get('/cities', async (_req, res) => {
  sendSuccess(res, { cities: await coachingCatalog.listAdminCities() });
});

coachingAdminRoutes.patch(
  '/cities/:cityId',
  validate({ params: cityIdParams, body: renameCityBody }, firstIssue),
  async (req, res) => {
    sendSuccess(res, {
      city: await coachingCatalog.renameCity(req.params.cityId, req.body.name),
    });
  },
);

coachingAdminRoutes.post(
  '/cities/:cityId/merge',
  validate({ params: cityIdParams, body: mergeCityBody }, firstIssue),
  async (req, res) => {
    sendSuccess(res, {
      city: await coachingCatalog.mergeCity(req.params.cityId, req.body.intoCityId),
    });
  },
);

// Trials: /api/admin/coaching/trials, /api/admin/coaching/trial-settings
registerTrialAdminRoutes(coachingAdminRoutes);
// Trial slots: /api/admin/coaches/:coachId/trial-slots...
registerTrialSlotAdminRoutes(coachAdminRoutes);
registerPlanAdminRoutes(coachAdminRoutes, coachingAdminRoutes);
