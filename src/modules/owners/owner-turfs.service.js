/**
 * The turf owner's turfs (Partner App): details and edits. An owner reaches only the turfs
 * whose `ownerId` is theirs (another turf answers 404); admins pass every turf.
 *
 * Edits never touch bookings: the update writes only the listing fields (never `timeSlots` or
 * `bookingSlots`) in a transaction that first reads the turf document. Every booking path
 * (online orders, slot bookings, offline bookings, blocks) reads and writes that same document
 * in its own transaction, so an edit and a booking can't interleave: Firestore retries the
 * later one on fresh data. Existing bookings keep the hour, price and details they were booked
 * with; a new price applies to new bookings only. Opening hours can't be narrowed past an
 * upcoming booking (409, nothing changes).
 */
import { config } from '#src/config/index.js';
import { toIsoString } from '#src/core/db/dates.js';
import { runTransaction } from '#src/core/db/transaction.js';
import { BadRequestError, ConflictError, NotFoundError } from '#src/core/errors/index.js';
import { logger } from '#src/core/logger.js';
import { deleteFile } from '#src/infrastructure/storage.js';
import { isActiveBlocking, normalizeBooking } from '#src/modules/bookings/booking.model.js';
import { toIst } from '#src/modules/coaching/trial-time.js';
import { turfBookingsRepository } from '#src/modules/turf-bookings/turf-bookings.repository.js';
import { bookingStats, entryDate } from '#src/modules/turf-ops/turf-ledger.js';
import { operatingHours } from '#src/modules/turf-ops/turf-ops.service.js';
import {
  entryState,
  HOUR_STATE,
  normalizeHourLabel,
  startHour,
} from '#src/modules/turf-ops/turf-schedule.js';
import { turfsRepository } from '#src/modules/turfs/turfs.repository.js';
import { uploadTurfImage } from '#src/modules/turfs/turfs.service.js';

const MAX_GALLERY = 10;

/**
 * A turf image we uploaded (Turf/... in our bucket, signed or Firebase-style URL), so it may be
 * deleted when replaced. Owners can store any https URL (S3, CDN), so anything else, including
 * a crafted URL that merely contains the bucket name, is never deleted from our bucket.
 */
export function isOwnTurfImage(url) {
  const bucket = config.firebase.storageBucket;
  if (!bucket || typeof url !== 'string') return false;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') return false;
  const { hostname, pathname } = parsed;
  return (
    (hostname === 'storage.googleapis.com' && pathname.startsWith(`/${bucket}/Turf/`)) ||
    (hostname === 'firebasestorage.googleapis.com' &&
      pathname.startsWith(`/v0/b/${bucket}/o/Turf%2F`))
  );
}
const isOwnFile = isOwnTurfImage;

async function deleteOwnFiles(urls, log) {
  await Promise.all(urls.filter(isOwnFile).map((url) => deleteFile(url, log)));
}

/** The turf state ({ turf, slots, legacy }) if the caller may manage it; 404 otherwise. */
async function manageable(identity, turfId, { tx } = {}) {
  const state = await turfBookingsRepository.readTurf(turfId, { tx });
  if (!state || (!identity.isAdmin && state.turf.ownerId !== identity.uid)) {
    throw new NotFoundError('Turf not found');
  }
  return state;
}

/** What the owner sees of one turf. */
export function ownerTurfView({ turf, slots, legacy }, now = new Date()) {
  const today = toIst(now).date;
  const hours = operatingHours(turf);
  return {
    id: turf.id,
    name: turf.name ?? null,
    address: turf.address ?? null,
    city: turf.city ?? null,
    coordinates: turf.coordinates ?? null,
    location: turf.location ?? null,
    description: turf.description ?? null,
    price: turf.price ?? null,
    rating: turf.rating ?? null,
    isTopTurf: turf.isTopTurf === true,
    active: turf.active !== false,
    availability: turf.availability ?? null,
    sport: turf.sport,
    formats: turf.formats,
    amenities: turf.amenities,
    imageurl: turf.imageurl && !turf.imageurl.startsWith('data:') ? turf.imageurl : null,
    images: turf.images,
    hours: {
      openHour: turf.openHour ?? null,
      closeHour: turf.closeHour ?? null,
      // What the day schedule lists (the turf's own hours, else the platform default).
      effective: { open: hours.open, close: hours.close, source: hours.source },
    },
    slots: { active: slots.filter((s) => s.active).length, total: slots.length },
    bookings: bookingStats(turf, legacy, today, now),
    createdAt: toIsoString(turf.createdAt),
    updatedAt: toIsoString(turf.updatedAt),
  };
}

/**
 * Upcoming bookings and holds (online, offline, slot mirrors, split holds) that would fall
 * outside the new hours. Manual blocks don't count (they close an hour, nothing to protect).
 */
export function bookingsOutsideHours(legacyRaws, turfId, { open, close }, now = new Date()) {
  const today = toIst(now).date;
  const outside = [];
  for (const raw of legacyRaws) {
    if (!raw || typeof raw !== 'object') continue;
    const b = normalizeBooking(raw, turfId);
    if (!isActiveBlocking(b, now) || entryState(b) === HOUR_STATE.DISABLED) continue;
    const date = entryDate(b, now);
    if (!date || date < today) continue;
    const label = normalizeHourLabel(b.timeSlot);
    if (!label) continue;
    const hour = startHour(label);
    if (hour < open || hour >= close) outside.push({ date, timeSlot: label, status: b.status });
  }
  return outside.sort(
    (a, b) => a.date.localeCompare(b.date) || a.timeSlot.localeCompare(b.timeSlot),
  );
}

/** The hours after the patch: both set, or both cleared (platform default). */
function nextHours(turf, patch) {
  const open = patch.openHour !== undefined ? patch.openHour : (turf.openHour ?? null);
  const close = patch.closeHour !== undefined ? patch.closeHour : (turf.closeHour ?? null);
  if ((open === null) !== (close === null)) {
    throw new BadRequestError('Set both openHour and closeHour, or clear both');
  }
  if (open !== null && close <= open) throw new BadRequestError('closeHour must be after openHour');
  return { open, close };
}

const changedHours = (turf, hours) =>
  (turf.openHour ?? null) !== hours.open || (turf.closeHour ?? null) !== hours.close;

export const ownerTurfsService = {
  /** GET /me/turfs/:turfId */
  async get(identity, turfId, now = new Date()) {
    return { turf: ownerTurfView(await manageable(identity, turfId), now) };
  },

  /**
   * PATCH /me/turfs/:turfId. @returns { turf, changed, notes } where notes tell the app what an
   * edit means for bookings (new price for new bookings only, upcoming bookings kept when the
   * turf is paused).
   */
  async update(identity, turfId, patch, log = logger, now = new Date()) {
    const removedImages = [];
    let before;
    await runTransaction(async (tx) => {
      const state = await manageable(identity, turfId, { tx });
      const { turf } = state;
      before = turf;
      const hours = nextHours(turf, patch);
      if (changedHours(turf, hours)) {
        const effective = operatingHours({ openHour: hours.open, closeHour: hours.close });
        const outside = bookingsOutsideHours(state.legacy, turfId, effective, now);
        if (outside.length) {
          throw new ConflictError(
            'Upcoming bookings fall outside the new hours. Cancel or move them first.',
            { bookingsOutsideHours: outside },
          );
        }
      }
      if (patch.images) {
        removedImages.push(...turf.images.filter((url) => !patch.images.includes(url)));
      }
      if (patch.imageurl !== undefined && turf.imageurl && turf.imageurl !== patch.imageurl) {
        removedImages.push(turf.imageurl);
      }
      await turfsRepository.update(
        turfId,
        {
          ...patch,
          ...(patch.images && { images: [...new Set(patch.images)] }),
          updatedBy: identity.uid,
        },
        { tx },
      );
    });
    await deleteOwnFiles(removedImages, log);

    const after = await manageable(identity, turfId);
    const notes = [];
    if (patch.price !== undefined && patch.price !== before.price) {
      notes.push('The new price applies to new bookings; existing bookings keep their price.');
    }
    if (patch.active === false && before.active !== false) {
      const upcoming = ownerTurfView(after, now).bookings.upcoming.bookings;
      notes.push(
        `The turf no longer takes new bookings. ${upcoming} upcoming booking(s) stay as booked.`,
      );
    }
    return {
      turf: ownerTurfView(after, now),
      changed: Object.keys(patch),
      notes,
    };
  },

  /**
   * PUT /me/turfs/:turfId/image (multipart `image`): the cover image. POST .../images adds a
   * gallery image (`gallery: true`). The file is uploaded first and deleted again if saving
   * fails; a replaced cover is deleted afterwards (our own Storage files only).
   */
  async uploadImage(identity, turfId, file, { gallery = false } = {}, log = logger) {
    if (!file) throw new BadRequestError('Image is required (file field "image").');
    const { turf } = await manageable(identity, turfId);
    if (gallery && turf.images.length >= MAX_GALLERY) {
      throw new ConflictError(`A turf can have at most ${MAX_GALLERY} gallery images.`);
    }
    const url = await uploadTurfImage(file, turf.name);
    let replaced = null;
    try {
      await runTransaction(async (tx) => {
        const fresh = await manageable(identity, turfId, { tx });
        if (gallery) {
          if (fresh.turf.images.length >= MAX_GALLERY) {
            throw new ConflictError(`A turf can have at most ${MAX_GALLERY} gallery images.`);
          }
          await turfsRepository.update(
            turfId,
            { images: [...fresh.turf.images, url], updatedBy: identity.uid },
            { tx },
          );
        } else {
          replaced = fresh.turf.imageurl || null;
          await turfsRepository.update(turfId, { imageurl: url, updatedBy: identity.uid }, { tx });
        }
      });
    } catch (err) {
      await deleteFile(url, log);
      throw err;
    }
    if (replaced) await deleteOwnFiles([replaced], log);
    return { turf: ownerTurfView(await manageable(identity, turfId)), url };
  },
};
