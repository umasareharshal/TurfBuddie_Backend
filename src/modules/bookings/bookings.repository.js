/**
 * Bookings live inside `Turfs/{turfId}.timeSlots`. This repository is the ONLY code that knows
 * that, so moving bookings to their own collection later only changes this file.
 */
import { FieldValue } from 'firebase-admin/firestore';

import { readDoc, readQuery, updateDoc } from '#src/core/db/transaction.js';
import { toArray } from '#src/core/db/values.js';
import { validateWrite } from '#src/core/db/write-validation.js';
import { NotFoundError } from '#src/core/errors/index.js';
import { COLLECTIONS, collection } from '#src/infrastructure/collections.js';

import { isOnBookingDate, toIsoDay } from './booking-date.js';
import { bookingWriteSchema, isActiveBlocking, normalizeBooking } from './booking.model.js';

const turfRef = (turfId) => collection(COLLECTIONS.TURFS).doc(turfId);

async function readStoredSlots(turfId, tx) {
  const snap = await readDoc(turfRef(turfId), tx);
  if (!snap.exists) throw new NotFoundError('Turf not found');
  return toArray(snap.data().timeSlots);
}

function requireDay(date) {
  const day = toIsoDay(date);
  if (!day) throw new TypeError(`Invalid booking date: ${String(date)}`);
  return day;
}

export const bookingsRepository = {
  /** All bookings of a turf. Throws NotFoundError when the turf does not exist. */
  async listByTurf(turfId, { tx } = {}) {
    const stored = await readStoredSlots(turfId, tx);
    return stored.map((raw) => normalizeBooking(raw, turfId));
  },

  /**
   * Bookings of a turf on one date ("YYYY-MM-DD" or Date), matched on monthSlot with the year
   * inferred from when each booking was made (isOnBookingDate: last year's "20 Dec" is not this
   * year's). `blockingOnly` keeps only bookings that make the slot unavailable right now
   * (blocking status, expired holds excluded).
   */
  async listByTurfAndDate(turfId, date, { tx, blockingOnly = false } = {}) {
    const day = requireDay(date);
    const bookings = await bookingsRepository.listByTurf(turfId, { tx });
    return bookings.filter(
      (b) => isOnBookingDate(b, day) && (!blockingOnly || isActiveBlocking(b)),
    );
  },

  /** The booking that blocks `timeSlot` on `date`, or null when the slot is free. */
  async findBlockingBooking(turfId, date, timeSlot, { tx } = {}) {
    const bookings = await bookingsRepository.listByTurfAndDate(turfId, date, {
      tx,
      blockingOnly: true,
    });
    return bookings.find((b) => b.timeSlot === timeSlot) ?? null;
  },

  /**
   * Every booking made by a user, across all turfs. Bookings are embedded in turf documents,
   * so this reads all turfs (fine at the current size: 7 turfs).
   * @returns {Promise<Array<ReturnType<typeof normalizeBooking> & { turfName: string | null,
   *   turf: { name, imageurl, address, rating } }>>}
   */
  async listByUser(userUid, { tx } = {}) {
    const snap = await readQuery(collection(COLLECTIONS.TURFS), tx);
    return snap.docs.flatMap((doc) =>
      toArray(doc.data().timeSlots)
        .filter((raw) => raw?.userUid === userUid)
        .map((raw) => {
          const t = doc.data();
          return Object.assign(normalizeBooking(raw, doc.id), {
            turfName: t.name ?? null,
            turf: {
              name: t.name ?? null,
              imageurl: t.imageurl ?? null,
              address: t.address ?? null,
              rating: Number.isFinite(Number(t.rating)) ? Number(t.rating) : null,
            },
          });
        }),
    );
  },

  /**
   * Every booking of every turf (optionally only the given turf ids), with the turf name.
   * Reads all turf documents; fine at the current size.
   */
  async listAll({ turfIds = null, tx } = {}) {
    const snap = await readQuery(collection(COLLECTIONS.TURFS), tx);
    return snap.docs
      .filter((doc) => !turfIds || turfIds.includes(doc.id))
      .flatMap((doc) =>
        toArray(doc.data().timeSlots).map((raw) =>
          Object.assign(normalizeBooking(raw, doc.id), { turfName: doc.data().name ?? null }),
        ),
      );
  },

  /**
   * Adds new bookings to a turf with arrayUnion. Each booking is validated first.
   * Check availability (findBlockingBooking) in the same transaction before calling this.
   */
  async append(turfId, bookings, { tx } = {}) {
    const valid = bookings.map((b) => validateWrite(bookingWriteSchema, b, 'booking'));
    if (valid.length === 0) return;
    await updateDoc(turfRef(turfId), { timeSlots: FieldValue.arrayUnion(...valid) }, tx);
  },

  /**
   * Writes a turf's whole booking list read earlier in the same transaction (the slot bookings
   * module reads the turf once, then mirrors its bookings here: see turf-bookings/turf-slots.js).
   * Mirror entries (`turfBookingId` set) are validated; older entries are written back as read.
   * @param {object[]} raws the stored maps, changed
   */
  async overwrite(turfId, raws, { tx } = {}) {
    const next = raws.map((raw) =>
      raw?.turfBookingId ? validateWrite(bookingWriteSchema, raw, 'booking') : raw,
    );
    await updateDoc(turfRef(turfId), { timeSlots: next }, tx);
  },

  /**
   * Rewrites a turf's bookings: `change(storedSlots)` receives the raw stored maps and returns
   * the new array (used to change a status, cancel or unblock). Reads the turf first, so in a
   * transaction call it before any other write.
   * @param {(stored: object[]) => object[]} change
   */
  async replace(turfId, change, { tx } = {}) {
    const stored = await readStoredSlots(turfId, tx);
    const next = change(stored.slice());
    if (!Array.isArray(next)) throw new TypeError('replace(): change() must return an array');
    await updateDoc(turfRef(turfId), { timeSlots: next }, tx);
    return next.map((raw) => normalizeBooking(raw, turfId));
  },
};
