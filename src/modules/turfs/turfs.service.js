import { toArray } from '#src/core/db/values.js';
import { BadRequestError, NotFoundError } from '#src/core/errors/index.js';
import { deleteFile, uploadFile } from '#src/infrastructure/storage.js';
import { isOnSlotDate, toSlotDate } from '#src/modules/bookings/booking-date.js';
import {
  BOOKING_STATUS,
  PUBLIC_BOOKING_FIELDS,
  isBlocking,
  isHoldActive,
  normalizeBooking,
} from '#src/modules/bookings/booking.model.js';
import { bookingsRepository } from '#src/modules/bookings/bookings.repository.js';
import { orderExpiry } from '#src/modules/orders/order-expiry.js';
import { ownersRepository } from '#src/modules/owners/owners.repository.js';

import { turfsRepository } from './turfs.repository.js';
import { browseItem, popularItem, publicTurf, turfWithOwnerName } from './turfs.legacy.js';

/** Standard operating slots per day (9 AM - 9 PM), as used by the browse listing. */
export const TOTAL_DAILY_SLOTS = 13;
const POPULAR_LIMIT = 6;

const bookingsOf = (turf) =>
  toArray(turf.raw.timeSlots).map((raw) => normalizeBooking(raw, turf.id));

async function ownerNamesById(ownerIds) {
  const unique = [...new Set(ownerIds.filter(Boolean))];
  const owners = await Promise.all(unique.map((id) => ownersRepository.findById(id)));
  return new Map(unique.map((id, i) => [id, owners[i]?.name || 'Unknown']));
}

function pick(object, keys) {
  return Object.fromEntries(keys.filter((k) => k in object).map((k) => [k, object[k]]));
}

/** `{ id, ...stored }` without the partner API key (old POST/PUT response shape). */
async function storedTurf(turfId) {
  const turf = await turfsRepository.findById(turfId);
  const { hellotickApiKey: _secret, ...data } = turf.raw;
  return { id: turf.id, ...data };
}

async function assertOwnerExists(ownerId) {
  if (ownerId && !(await ownersRepository.findById(ownerId))) {
    throw new BadRequestError('Owner not found');
  }
}

async function uploadTurfImage(file, turfName) {
  const { url } = await uploadFile({
    buffer: file.buffer,
    contentType: file.mimetype,
    folder: `Turf/${(turfName || 'turf').replace(/\s+/g, '-')}`,
    filename: file.originalname || 'image.jpg',
  });
  return url;
}

/** Form values -> stored turf fields (same shape the old routes wrote). */
function turfFields(form) {
  return {
    name: form.name,
    address: form.address,
    city: form.city ?? null,
    coordinates: form.coordinates,
    price: form.price,
    active: form.active,
    availability: form.availability,
    formats: form.formats,
    sport: form.sport,
    amenities: form.amenities,
    rating: form.rating,
    ...(form.ownerId && { ownerId: form.ownerId }),
  };
}

export const turfsService = {
  /**
   * Creates a turf (admin). The image is uploaded first; if saving the turf fails, the image
   * is deleted again. @returns the stored turf
   */
  async createTurf(form, file, log) {
    await assertOwnerExists(form.ownerId);
    const imageurl = file ? await uploadTurfImage(file, form.name) : '';
    try {
      const id = await turfsRepository.create({ ...turfFields(form), imageurl });
      return storedTurf(id);
    } catch (err) {
      if (imageurl) await deleteFile(imageurl, log);
      throw err;
    }
  },

  /**
   * Updates a turf (admin). A new image replaces the old one, which is deleted afterwards
   * (best effort). Bookings are never touched. @returns the stored turf
   */
  async updateTurf(turfId, form, file, log) {
    const existing = await turfsRepository.findById(turfId);
    if (!existing) throw new NotFoundError('Turf not found');
    await assertOwnerExists(form.ownerId);

    const oldImage = existing.raw.imageurl || '';
    const imageurl = file
      ? await uploadTurfImage(file, form.name)
      : oldImage.startsWith('data:')
        ? ''
        : oldImage;
    try {
      await turfsRepository.update(turfId, { ...turfFields(form), imageurl });
    } catch (err) {
      if (file) await deleteFile(imageurl, log);
      throw err;
    }
    if (file && oldImage && !oldImage.startsWith('data:') && oldImage !== imageurl) {
      await deleteFile(oldImage, log);
    }
    return storedTurf(turfId);
  },

  /** All turfs with their owner's name (admin). */
  async listWithOwnerNames() {
    const turfs = await turfsRepository.list();
    const names = await ownerNamesById(turfs.map((t) => t.ownerId));
    return turfs.map((t) => turfWithOwnerName(t, names.get(t.ownerId) ?? 'Unknown'));
  },

  /** One turf with its owner's name (admin). */
  async getWithOwnerName(turfId) {
    const turf = await turfsRepository.findById(turfId);
    if (!turf) throw new NotFoundError('Turf not found');
    const names = await ownerNamesById([turf.ownerId]);
    return turfWithOwnerName(turf, names.get(turf.ownerId) ?? 'Unknown');
  },

  /** One turf for the public details page: listing fields only, never bookings or keys. */
  async getPublic(turfId) {
    const turf = await turfsRepository.findById(turfId);
    if (!turf) throw new NotFoundError('Turf not found');
    return publicTurf(turf);
  },

  /** Public listing with today's free slots. "Today" is the UTC date, like the old route. */
  async browse(now = new Date()) {
    const today = toSlotDate(now);
    const turfs = await turfsRepository.list();
    return turfs.map((turf) => {
      const bookedToday = bookingsOf(turf).filter(
        (b) => isOnSlotDate(b.monthSlot, today) && isBlocking(b),
      ).length;
      return browseItem(turf, {
        availableSlotsToday: Math.max(0, TOTAL_DAILY_SLOTS - bookedToday),
        totalSlots: TOTAL_DAILY_SLOTS,
      });
    });
  },

  /**
   * Top turfs by number of bookings. The old route counted a `Bookings` collection that does
   * not exist (every count was 0); this counts the real bookings in `Turfs.timeSlots`.
   */
  async popular() {
    const turfs = await turfsRepository.list();
    return turfs
      .map((turf) => {
        const bookings = bookingsOf(turf).filter(isBlocking);
        const slotCounts = {};
        for (const b of bookings) {
          if (b.timeSlot) slotCounts[b.timeSlot] = (slotCounts[b.timeSlot] ?? 0) + 1;
        }
        return popularItem(turf, { totalBookings: bookings.length, slotCounts });
      })
      .sort((a, b) => b.totalBookings - a.totalBookings)
      .slice(0, POPULAR_LIMIT);
  },

  /**
   * Taken slots of a turf on a date, for the booking page. Expired split-payment holds count
   * as free. Bookings are returned without customer details (the old route exposed them).
   */
  async bookedSlotsOn(turfId, date) {
    orderExpiry.sweepSoon({ turfId }); // lazy expiry of unpaid orders holding this turf's slots
    let bookings;
    try {
      bookings = await bookingsRepository.listByTurfAndDate(turfId, date, { blockingOnly: true });
    } catch (err) {
      if (err instanceof NotFoundError)
        throw new NotFoundError(`Turf with ID '${turfId}' not found.`);
      throw err;
    }

    const active = bookings.filter((b) => isHoldActive(b));
    const labels = (b) =>
      Array.isArray(b.raw.timeSlots)
        ? b.raw.timeSlots.filter(Boolean)
        : b.timeSlot
          ? [b.timeSlot]
          : [];
    // Every unavailable slot (unchanged contract), and separately the ones only held by a
    // checkout still being paid: they free up at holdExpiresAt or when that checkout is
    // cancelled, so the apps can show them as "on hold" rather than "booked".
    const bookedSlots = active.flatMap(labels);
    const heldSlots = active.filter((b) => b.status === BOOKING_STATUS.PENDING).flatMap(labels);
    return {
      bookedSlots,
      heldSlots,
      bookings: active.map((b) => pick(b.raw, PUBLIC_BOOKING_FIELDS)),
    };
  },
};
