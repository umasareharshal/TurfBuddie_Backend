import { FieldValue } from 'firebase-admin/firestore';

import { fromQuery, fromSnapshot } from '#src/core/db/entity.js';
import { readDoc, readQuery, setDoc, updateDoc } from '#src/core/db/transaction.js';
import { toArray } from '#src/core/db/values.js';
import { validateWrite } from '#src/core/db/write-validation.js';
import { COLLECTIONS, collection } from '#src/infrastructure/collections.js';
import { bookingsRepository } from '#src/modules/bookings/bookings.repository.js';
import { normalizeTurf } from '#src/modules/turfs/turf.model.js';

import {
  normalizeTurfBooking,
  toTurfSlot,
  turfBookingUpdateSchema,
  turfBookingWriteSchema,
  turfSlotsWriteSchema,
} from './turf-booking.model.js';

const bookings = () => collection(COLLECTIONS.TURF_BOOKINGS);
const turfs = () => collection(COLLECTIONS.TURFS);
const lockRef = (turfId) => collection(COLLECTIONS.TURF_BOOKING_LOCKS).doc(turfId);

const byStart = (a, b) => (a.start?.getTime() ?? 0) - (b.start?.getTime() ?? 0);

/** { turf, slots, legacy } of a turf document: the turf, its slots and `timeSlots` as stored. */
function turfState(snap) {
  if (!snap.exists) return null;
  const data = snap.data();
  return {
    turf: { id: snap.id, ...normalizeTurf(data) },
    slots: toArray(data.bookingSlots).map(toTurfSlot).filter(Boolean),
    legacy: toArray(data.timeSlots),
  };
}

export const turfBookingsRepository = {
  async findById(bookingId, { tx } = {}) {
    return fromSnapshot(await readDoc(bookings().doc(bookingId), tx), normalizeTurfBooking);
  },

  async listByTurf(turfId, { tx } = {}) {
    const snap = await readQuery(bookings().where('turfId', '==', turfId), tx);
    return fromQuery(snap, normalizeTurfBooking).sort(byStart);
  },

  /** Bookings of a turf on one India date (YYYY-MM-DD), any status. */
  async listByTurfAndDate(turfId, date, { tx } = {}) {
    const query = bookings().where('turfId', '==', turfId).where('date', '==', date);
    return fromQuery(await readQuery(query, tx), normalizeTurfBooking).sort(byStart);
  },

  async listByUser(userUid, { tx } = {}) {
    const snap = await readQuery(bookings().where('userUid', '==', userUid), tx);
    return fromQuery(snap, normalizeTurfBooking).sort(byStart);
  },

  async listByStatus(status) {
    return fromQuery(await bookings().where('status', '==', status).get(), normalizeTurfBooking);
  },

  /** The customer's booking made with this idempotency key, or null. */
  async findByIdempotencyKey(userUid, key, { tx } = {}) {
    const query = bookings()
      .where('userUid', '==', userUid)
      .where('idempotencyKey', '==', key)
      .limit(1);
    return fromQuery(await readQuery(query, tx), normalizeTurfBooking)[0] ?? null;
  },

  newId() {
    return bookings().doc().id;
  },

  async create(bookingId, data, { tx } = {}) {
    const valid = validateWrite(turfBookingWriteSchema, data, 'turf booking');
    const now = FieldValue.serverTimestamp();
    await setDoc(bookings().doc(bookingId), { ...valid, createdAt: now, updatedAt: now }, tx);
  },

  async update(bookingId, data, { tx } = {}) {
    const valid = validateWrite(turfBookingUpdateSchema, data, 'turf booking update');
    await updateDoc(
      bookings().doc(bookingId),
      { ...valid, updatedAt: FieldValue.serverTimestamp() },
      tx,
    );
  },

  /**
   * Serialises everything that changes a turf's slots or slot bookings: read it FIRST in the
   * transaction and `touchLock` it last, so two customers can't both take the last place and an
   * owner's edit can't slip past a booking in progress.
   */
  readLock(turfId, tx) {
    return tx.get(lockRef(turfId));
  },

  touchLock(turfId, tx) {
    tx.set(lockRef(turfId), { at: FieldValue.serverTimestamp() });
  },

  /** The turf, its slots and its older bookings (`timeSlots`), from one read. Null: no turf. */
  async readTurf(turfId, { tx } = {}) {
    return turfState(await readDoc(turfs().doc(turfId), tx));
  },

  /** Turfs with their slots: those of one owner, or every turf (ownerId null, admins). */
  async listTurfs({ ownerId = null } = {}) {
    const query = ownerId ? turfs().where('ownerId', '==', ownerId) : turfs();
    return (await query.get()).docs.map(turfState);
  },

  async saveSlots(turfId, slots, { tx } = {}) {
    const valid = validateWrite(turfSlotsWriteSchema, slots, 'turf slots');
    await updateDoc(
      turfs().doc(turfId),
      { bookingSlots: valid, updatedAt: FieldValue.serverTimestamp() },
      tx,
    );
  },

  /** Writes `Turfs.timeSlots` read earlier in the transaction (slot booking mirrors updated). */
  async saveLegacy(turfId, raws, { tx } = {}) {
    await bookingsRepository.overwrite(turfId, raws, { tx });
  },
};
