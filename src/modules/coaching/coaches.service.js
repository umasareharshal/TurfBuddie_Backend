/**
 * Coaches: self-signup applications, admin moderation, the public listing and the coach's own
 * profile. See coaching.model.js for the data and lifecycle.
 *
 * Accounts work like turf owners: a coach logs in with email + password. The account is
 * created when the coach is approved (or added by an admin), with the `role: 'coach'` claim,
 * and the coach receives a "set your password" link by email. No password is ever emailed.
 */
import { z } from 'zod';

import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from '#src/core/errors/index.js';
import { authAccounts, isFirebaseAuthError } from '#src/modules/auth/auth-accounts.js';
import { turfsRepository } from '#src/modules/turfs/turfs.repository.js';

import { coachEmails } from './coach-emails.js';
import { deleteFile, idDocumentLink, storeIdDocument, storePhoto } from './coach-files.js';
import {
  adminView,
  cardView,
  matchesFilters,
  ownView,
  publicView,
  rankCoaches,
} from './coach-views.js';
import { coachesRepository } from './coaches.repository.js';
import { areasOfCoach, coachingCatalog } from './coaching-catalog.service.js';
import {
  COACH_SOURCE,
  COACH_STATUS,
  ID_DOC_ACCESS,
  ID_DOC_RETENTION_DAYS,
  VENUE_TYPES,
  slugify,
} from './coaching.model.js';
import { profileSchema, profileShape } from './coaching.schema.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const deleteAfterDecision = (now = new Date()) =>
  new Date(now.getTime() + ID_DOC_RETENTION_DAYS * DAY_MS);

/** Sports, cities and active turfs, loaded once per request for building views. */
async function viewContext() {
  const [sports, cities, turfs] = await Promise.all([
    coachingCatalog.sportsById(),
    coachingCatalog.citiesById(),
    turfsRepository.list({ activeOnly: true }),
  ]);
  return { sports, cities, turfs: new Map(turfs.map((t) => [t.id, t])) };
}

/** Stored venue shape (both venue types have every field, unused ones null). */
const toStoredVenue = (v) =>
  v.type === VENUE_TYPES.TURF
    ? { type: VENUE_TYPES.TURF, turfId: v.turfId, name: null, address: null, area: null }
    : {
        type: VENUE_TYPES.OTHER,
        turfId: null,
        name: v.name,
        address: v.address || null,
        area: v.area,
      };

/** The stored profile in request shape, to merge a PATCH into before re-validating it. */
function toProfileInput(coach, cityName) {
  return {
    name: coach.name,
    gender: coach.gender,
    sportIds: coach.sportIds,
    experienceYears: coach.experienceYears ?? 0,
    bio: coach.bio ?? '',
    languages: coach.languages,
    ageGroups: coach.ageGroups,
    modes: coach.modes,
    city: cityName ?? coach.cityId,
    area: coach.area,
    venues: coach.venues.map((v) =>
      v.type === VENUE_TYPES.TURF
        ? { type: VENUE_TYPES.TURF, turfId: v.turfId }
        : { type: VENUE_TYPES.OTHER, name: v.name, address: v.address ?? '', area: v.area },
    ),
    homeWholeCity: coach.homeWholeCity === true,
    homeAreas: coach.homeAreas,
    prices: coach.prices,
  };
}

/**
 * Checks references a profile makes (sports exist and are active, TurfBuddie venues are
 * active turfs) and turns it into stored fields. Only newly added sports and turfs are
 * checked, so a sport or turf deactivated later does not block editing other fields.
 */
async function toStoredProfile(profile, { previous } = {}) {
  const previousSports = new Set(previous?.sportIds ?? []);
  const newSports = profile.sportIds.filter((id) => !previousSports.has(id));
  if (newSports.length) {
    coachingCatalog.assertActiveSports(newSports, await coachingCatalog.sportsById());
  }

  const previousTurfs = new Set((previous?.venues ?? []).map((v) => v.turfId).filter(Boolean));
  for (const venue of profile.venues) {
    if (venue.type !== VENUE_TYPES.TURF || previousTurfs.has(venue.turfId)) continue;
    const turf = await turfsRepository.findById(venue.turfId);
    if (!turf) throw new NotFoundError(`Turf not found: ${venue.turfId}`);
    if (turf.active !== true) {
      throw new BadRequestError(`Only active turfs can be listed as venues (${turf.raw.name}).`);
    }
  }

  const venues = profile.venues.map(toStoredVenue);
  const home = profile.modes.includes('home');
  const stored = {
    name: profile.name,
    gender: profile.gender,
    sportIds: profile.sportIds,
    experienceYears: profile.experienceYears,
    bio: profile.bio,
    languages: profile.languages,
    ageGroups: profile.ageGroups,
    modes: profile.modes,
    area: profile.area,
    venues,
    homeWholeCity: home && profile.homeWholeCity,
    homeAreas: home && !profile.homeWholeCity ? profile.homeAreas : [],
    prices: profile.prices,
    startingPrice: Math.min(...profile.prices.map((p) => p.pricePerMonth)),
  };
  stored.cityId = await coachingCatalog.resolveCity(profile.city, areasOfCoach(stored));
  return stored;
}

/** Refuses an email that a live coach profile already uses (rejected applications don't count). */
async function assertEmailFree(email, { exceptCoachId } = {}) {
  const used = (await coachesRepository.listByEmail(email)).filter(
    (c) => c.id !== exceptCoachId && c.status !== COACH_STATUS.REJECTED,
  );
  if (used.length) {
    throw new ConflictError('A coach profile or application with this email already exists.');
  }
}

/** Refuses an email that already has a TurfBuddie login (player, owner, admin or coach). */
async function assertNoAccount(email) {
  if (await authAccounts.findByEmail(email)) {
    throw new ConflictError(
      'This email already has a TurfBuddie login. Use a different email for the coach account.',
    );
  }
}

/**
 * Creates the coach's login: email account (no password), `role: 'coach'` claim, and a
 * "set your password" link. Rolls the account back if a later step fails.
 * @returns {Promise<{ uid: string, passwordLink: string }>}
 */
async function createCoachAccount({ email, name }) {
  let account;
  try {
    account = await authAccounts.create({ email, displayName: name, emailVerified: false });
  } catch (err) {
    if (isFirebaseAuthError(err, 'auth/email-already-exists')) {
      throw new ConflictError(
        'This email already has a TurfBuddie login. Use a different email for the coach account.',
      );
    }
    if (isFirebaseAuthError(err, 'auth/invalid-email')) throw new BadRequestError(err.message);
    throw err;
  }
  try {
    await authAccounts.setCustomClaims(account.uid, { role: 'coach' });
    const passwordLink = await authAccounts.passwordResetLink(email);
    return { uid: account.uid, passwordLink };
  } catch (err) {
    await authAccounts.delete(account.uid).catch(() => {});
    throw err;
  }
}

/** Deletes files uploaded for a request that then failed. */
async function cleanUpFiles(paths, log) {
  for (const path of paths.filter(Boolean)) await deleteFile(path, log);
}

async function getCoach(coachId) {
  const coach = await coachesRepository.findById(coachId);
  if (!coach) throw new NotFoundError('Coach not found');
  return coach;
}

function assertStatus(coach, allowed, action) {
  if (!allowed.includes(coach.status)) {
    throw new ConflictError(`Cannot ${action} a coach whose status is ${coach.status}.`);
  }
}

async function adminResult(coachId, extra = {}) {
  const [coach, ctx] = await Promise.all([getCoach(coachId), viewContext()]);
  return { coach: adminView(coach, ctx), ...extra };
}

/** Re-validates the whole profile after a PATCH, so cross-field rules always hold. */
function validateMergedProfile(input) {
  const result = profileSchema.safeParse(input);
  if (!result.success) {
    throw new ValidationError(
      result.error.issues[0]?.message ?? 'Invalid profile',
      z.flattenError(result.error),
    );
  }
  return result.data;
}

const PROFILE_KEYS = Object.keys(profileShape);

/** Applies a PATCH to a coach's profile fields; returns the stored-field update. */
async function profileUpdate(coach, patch) {
  const profilePatch = Object.fromEntries(
    Object.entries(patch).filter(([key]) => PROFILE_KEYS.includes(key)),
  );
  if (!Object.keys(profilePatch).length) return {};
  const cities = await coachingCatalog.citiesById();
  const merged = validateMergedProfile({
    ...toProfileInput(coach, cities.get(coach.cityId)?.name),
    ...profilePatch,
  });
  return toStoredProfile(merged, { previous: coach });
}

export const coachesService = {
  // ---------------------------------------------------------------- public

  /**
   * @param {{ city?: string, area?: string, sport?: string, mode?: string, ageGroup?: string,
   *           gender?: string, q?: string, limit: number, cursor: number }} query
   */
  async list(query) {
    const [ctx, approved] = await Promise.all([viewContext(), coachesRepository.listApproved()]);

    let coaches = approved;
    if (query.city) {
      const cityId = await coachingCatalog.findCityId(query.city);
      coaches = cityId ? coaches.filter((c) => c.cityId === cityId) : [];
    }
    const filters = { ...query, sport: query.sport ? slugify(query.sport) : undefined };
    const ranked = rankCoaches(
      coaches.filter((c) => matchesFilters(c, filters, ctx)),
      { area: query.area },
      ctx,
    );

    const page = ranked.slice(query.cursor, query.cursor + query.limit);
    const next = query.cursor + query.limit;
    return {
      coaches: page.map((c) => cardView(c, ctx)),
      total: ranked.length,
      nextCursor: next < ranked.length ? next : null,
    };
  },

  /** Public profile; only approved coaches are visible. */
  async getPublic(coachId) {
    const coach = await coachesRepository.findById(coachId);
    if (!coach || coach.status !== COACH_STATUS.APPROVED)
      throw new NotFoundError('Coach not found');
    return publicView(coach, await viewContext());
  },

  // ---------------------------------------------------------------- self-signup

  /**
   * @param {object} body       validated application (applicationBody.data)
   * @param {{ photo?: object, idDocument?: object }} files
   */
  async apply(body, files, log) {
    if (!files.photo)
      throw new BadRequestError('A profile photo is required (file field "photo").');
    if (!files.idDocument) {
      throw new BadRequestError('An ID document is required (file field "idDocument").');
    }
    const { email, phone, idType, idLast4, consent: _consent, ...profile } = body;
    await assertEmailFree(email);
    const stored = await toStoredProfile(profile);

    const coachId = coachesRepository.newId();
    const uploaded = [];
    try {
      const photo = await storePhoto(files.photo);
      uploaded.push(photo.photoPath);
      const idDocPath = await storeIdDocument(coachId, files.idDocument);
      uploaded.push(idDocPath);

      const now = new Date();
      await coachesRepository.create(coachId, {
        ...stored,
        ...photo,
        status: COACH_STATUS.PENDING,
        source: COACH_SOURCE.SELF,
        createdBy: null,
        uid: null,
        email,
        phone,
        featured: false,
        featuredRank: null,
        availability: [],
        trialSlots: [],
        idType,
        idLast4,
        idDocPath,
        idDocUploadedAt: now,
        idDocDeleteAfter: null,
        idDocDeletedAt: null,
        consentAt: now,
        verifiedBy: null,
        verifiedAt: null,
        approvedAt: null,
        rejectionReason: null,
        suspendedReason: null,
      });
    } catch (err) {
      await cleanUpFiles(uploaded, log);
      throw err;
    }

    await coachEmails.applicationReceived(log, { to: email, name: stored.name });
    return { applicationId: coachId, status: COACH_STATUS.PENDING };
  },

  // ---------------------------------------------------------------- the coach

  async getOwn(uid) {
    const coach = await coachesRepository.findByUid(uid);
    if (!coach) throw new NotFoundError('No coach profile for this account');
    return ownView(coach, await viewContext());
  },

  /** Approved coaches edit their profile; changes are live immediately. */
  async updateOwn(uid, patch) {
    const coach = await coachesRepository.findByUid(uid);
    if (!coach) throw new NotFoundError('No coach profile for this account');
    if (coach.status !== COACH_STATUS.APPROVED) {
      throw new ForbiddenError(`Your profile is ${coach.status} and cannot be edited.`);
    }
    const update = await profileUpdate(coach, patch);
    if (patch.phone) update.phone = patch.phone;
    await coachesRepository.update(coach.id, update);
    return this.getOwn(uid);
  },

  async replaceOwnPhoto(uid, file, log) {
    const coach = await coachesRepository.findByUid(uid);
    if (!coach) throw new NotFoundError('No coach profile for this account');
    if (coach.status !== COACH_STATUS.APPROVED) {
      throw new ForbiddenError(`Your profile is ${coach.status} and cannot be edited.`);
    }
    await this.replacePhoto(coach, file, log);
    return this.getOwn(uid);
  },

  async replacePhoto(coach, file, log) {
    if (!file) throw new BadRequestError('Photo is required (file field "photo").');
    const photo = await storePhoto(file);
    try {
      await coachesRepository.update(coach.id, photo);
    } catch (err) {
      await deleteFile(photo.photoPath, log);
      throw err;
    }
    if (coach.photoPath) await deleteFile(coach.photoPath, log);
  },

  // ---------------------------------------------------------------- admin

  /** @param {{ status?: string, city?: string, q?: string }} query */
  async adminList(query) {
    const [ctx, all] = await Promise.all([
      viewContext(),
      query.status ? coachesRepository.listByStatus(query.status) : coachesRepository.listAll(),
    ]);
    let coaches = all;
    if (query.city) {
      const cityId = (await coachingCatalog.findCityId(query.city)) ?? slugify(query.city);
      coaches = coaches.filter((c) => c.cityId === cityId);
    }
    if (query.q) {
      const q = query.q.toLowerCase();
      const digits = q.replace(/\D/g, '');
      coaches = coaches.filter(
        (c) =>
          (c.name ?? '').toLowerCase().includes(q) ||
          (c.email ?? '').includes(q) ||
          (digits.length >= 4 && (c.phone ?? '').includes(digits)),
      );
    }
    coaches.sort((a, b) => (b.createdAt?.getTime() ?? 0) - (a.createdAt?.getTime() ?? 0));
    return coaches.map((c) => adminView(c, ctx));
  },

  async adminGet(coachId) {
    return adminResult(coachId);
  },

  /** Admin adds a coach directly: approved, account created, "set your password" email sent. */
  async adminCreate(body, files, adminUid, log) {
    const { email, phone, idType, idLast4, featured, featuredRank, ...profile } = body;
    await assertEmailFree(email);
    await assertNoAccount(email);
    const stored = await toStoredProfile(profile);

    const coachId = coachesRepository.newId();
    const uploaded = [];
    let account = null;
    try {
      const photo = files.photo
        ? await storePhoto(files.photo)
        : { photoUrl: null, photoPath: null };
      uploaded.push(photo.photoPath);
      const idDocPath = files.idDocument ? await storeIdDocument(coachId, files.idDocument) : null;
      uploaded.push(idDocPath);

      account = await createCoachAccount({ email, name: stored.name });
      const now = new Date();
      await coachesRepository.create(coachId, {
        ...stored,
        ...photo,
        status: COACH_STATUS.APPROVED,
        source: COACH_SOURCE.ADMIN,
        createdBy: adminUid,
        uid: account.uid,
        email,
        phone,
        featured,
        featuredRank,
        availability: [],
        trialSlots: [],
        idType,
        idLast4,
        idDocPath,
        idDocUploadedAt: idDocPath ? now : null,
        idDocDeleteAfter: idDocPath ? deleteAfterDecision(now) : null,
        idDocDeletedAt: null,
        consentAt: null,
        verifiedBy: adminUid,
        verifiedAt: now,
        approvedAt: now,
        rejectionReason: null,
        suspendedReason: null,
      });
      if (idDocPath) {
        await coachesRepository.logIdDocAccess({ coachId, adminUid, action: ID_DOC_ACCESS.UPLOAD });
      }
    } catch (err) {
      if (account) await authAccounts.delete(account.uid).catch(() => {});
      await cleanUpFiles(uploaded, log);
      throw err;
    }

    const passwordEmailSent = await coachEmails.approved(log, {
      to: email,
      name: stored.name,
      passwordLink: account.passwordLink,
    });
    return adminResult(coachId, { passwordEmailSent });
  },

  /** Admin edit: profile, contact, ID type and featured placement. */
  async adminUpdate(coachId, patch) {
    const coach = await getCoach(coachId);
    const update = await profileUpdate(coach, patch);

    if (patch.email && patch.email !== coach.email) {
      if (coach.uid) {
        throw new ConflictError("The email can't be changed after the coach's login was created.");
      }
      await assertEmailFree(patch.email, { exceptCoachId: coachId });
      update.email = patch.email;
    }
    for (const key of ['phone', 'idType', 'idLast4', 'featured', 'featuredRank']) {
      if (patch[key] !== undefined) update[key] = patch[key];
    }
    if (Object.keys(update).length) await coachesRepository.update(coachId, update);
    return adminResult(coachId);
  },

  async adminReplacePhoto(coachId, file, log) {
    await this.replacePhoto(await getCoach(coachId), file, log);
    return adminResult(coachId);
  },

  /** Uploads or replaces the ID file. After a decision, the new file is deleted in 30 days too. */
  async adminReplaceIdDocument(coachId, file, adminUid, log) {
    if (!file) throw new BadRequestError('ID document is required (file field "idDocument").');
    const coach = await getCoach(coachId);
    const path = await storeIdDocument(coachId, file);
    const now = new Date();
    try {
      await coachesRepository.update(coachId, {
        idDocPath: path,
        idDocUploadedAt: now,
        idDocDeletedAt: null,
        idDocDeleteAfter: coach.status === COACH_STATUS.PENDING ? null : deleteAfterDecision(now),
      });
    } catch (err) {
      await deleteFile(path, log);
      throw err;
    }
    if (coach.idDocPath) await deleteFile(coach.idDocPath, log);
    await coachesRepository.logIdDocAccess({
      coachId,
      adminUid,
      action: coach.idDocPath ? ID_DOC_ACCESS.REPLACE : ID_DOC_ACCESS.UPLOAD,
    });
    return adminResult(coachId);
  },

  /** A link to the ID file that expires in a few minutes. Every call is logged. */
  async adminIdDocumentLink(coachId, adminUid) {
    const coach = await getCoach(coachId);
    if (!coach.idDocPath) {
      throw new NotFoundError(
        coach.idDocDeletedAt
          ? 'The ID document was deleted after the verification period.'
          : 'No ID document was uploaded for this coach.',
      );
    }
    const link = await idDocumentLink(coach.idDocPath);
    await coachesRepository.logIdDocAccess({ coachId, adminUid, action: ID_DOC_ACCESS.VIEW });
    return link;
  },

  async approve(coachId, adminUid, log) {
    const coach = await getCoach(coachId);
    assertStatus(coach, [COACH_STATUS.PENDING], 'approve');
    await assertEmailFree(coach.email, { exceptCoachId: coachId });

    const account = await createCoachAccount({ email: coach.email, name: coach.name });
    const now = new Date();
    try {
      await coachesRepository.update(coachId, {
        status: COACH_STATUS.APPROVED,
        uid: account.uid,
        verifiedBy: adminUid,
        verifiedAt: now,
        approvedAt: now,
        rejectionReason: null,
        idDocDeleteAfter: coach.idDocPath ? deleteAfterDecision(now) : null,
      });
    } catch (err) {
      await authAccounts.delete(account.uid).catch(() => {});
      throw err;
    }
    const passwordEmailSent = await coachEmails.approved(log, {
      to: coach.email,
      name: coach.name,
      passwordLink: account.passwordLink,
    });
    return adminResult(coachId, { passwordEmailSent });
  },

  async reject(coachId, reason, log) {
    const coach = await getCoach(coachId);
    assertStatus(coach, [COACH_STATUS.PENDING], 'reject');
    await coachesRepository.update(coachId, {
      status: COACH_STATUS.REJECTED,
      rejectionReason: reason,
      idDocDeleteAfter: coach.idDocPath ? deleteAfterDecision() : null,
    });
    const emailSent = await coachEmails.rejected(log, {
      to: coach.email,
      name: coach.name,
      reason,
    });
    return adminResult(coachId, { emailSent });
  },

  /** Hides the coach and signs them out everywhere. They can still log in and see why. */
  async suspend(coachId, reason, log) {
    const coach = await getCoach(coachId);
    assertStatus(coach, [COACH_STATUS.APPROVED], 'suspend');
    await coachesRepository.update(coachId, {
      status: COACH_STATUS.SUSPENDED,
      suspendedReason: reason,
    });
    if (coach.uid) await authAccounts.revokeSessions(coach.uid);
    const emailSent = await coachEmails.suspended(log, {
      to: coach.email,
      name: coach.name,
      reason,
    });
    return adminResult(coachId, { emailSent });
  },

  async reinstate(coachId, log) {
    const coach = await getCoach(coachId);
    assertStatus(coach, [COACH_STATUS.SUSPENDED], 'reinstate');
    await coachesRepository.update(coachId, {
      status: COACH_STATUS.APPROVED,
      suspendedReason: null,
    });
    const emailSent = await coachEmails.reinstated(log, { to: coach.email, name: coach.name });
    return adminResult(coachId, { emailSent });
  },

  /** Sends a new "set your password" link (e.g. the first one expired). */
  async sendPasswordLink(coachId, log) {
    const coach = await getCoach(coachId);
    if (!coach.uid)
      throw new ConflictError('This coach has no login yet. Approve the coach first.');
    let passwordLink;
    try {
      passwordLink = await authAccounts.passwordResetLink(coach.email);
    } catch (err) {
      if (isFirebaseAuthError(err, 'auth/user-not-found')) {
        throw new ConflictError("The coach's login no longer exists.");
      }
      throw err;
    }
    const emailSent = await coachEmails.passwordLink(log, {
      to: coach.email,
      name: coach.name,
      passwordLink,
    });
    return { emailSent };
  },

  // ---------------------------------------------------------------- housekeeping

  /**
   * Deletes ID files whose retention period ended (30 days after approval or rejection). The
   * record of the check (type, last 4, who verified it) stays.
   * @returns {Promise<{ due: number, deleted: number }>}
   */
  async purgeExpiredIdDocuments({ now = new Date(), dryRun = false, log } = {}) {
    const due = await coachesRepository.listIdDocsDue(now);
    if (dryRun) return { due: due.length, deleted: 0 };
    let deleted = 0;
    for (const coach of due) {
      await deleteFile(coach.idDocPath, log);
      await coachesRepository.update(coach.id, { idDocPath: null, idDocDeletedAt: now });
      await coachesRepository.logIdDocAccess({
        coachId: coach.id,
        adminUid: 'system',
        action: ID_DOC_ACCESS.DELETE,
      });
      deleted += 1;
    }
    return { due: due.length, deleted };
  },
};
