import { FieldValue, Timestamp } from 'firebase-admin/firestore';

import { fromQuery, fromSnapshot } from '#src/core/db/entity.js';
import { deleteDoc, readDoc, readQuery, setDoc, updateDoc } from '#src/core/db/transaction.js';
import { validateWrite } from '#src/core/db/write-validation.js';
import { COLLECTIONS, SUBCOLLECTIONS, collection } from '#src/infrastructure/collections.js';

import {
  REGISTRATION_STATUS,
  TOURNAMENT_STATUS,
  normalizePendingRegistration,
  normalizeTeam,
  normalizeTournament,
  pendingRegistrationWriteSchema,
  teamWriteSchema,
  tournamentWriteSchema,
} from './tournament.model.js';

const tournaments = () => collection(COLLECTIONS.TOURNAMENTS);
const teams = (tournamentId) =>
  tournaments().doc(tournamentId).collection(SUBCOLLECTIONS.TOURNAMENT_TEAMS);
const pendingRegistrations = () => collection(COLLECTIONS.PENDING_REGISTRATIONS);

export const tournamentsRepository = {
  /** Newest first, like the existing listing (default 20). */
  async list({ limit = 20, tx } = {}) {
    const query = tournaments().orderBy('createdAt', 'desc').limit(limit);
    return fromQuery(await readQuery(query, tx), normalizeTournament);
  },

  async findById(tournamentId, { tx } = {}) {
    return fromSnapshot(await readDoc(tournaments().doc(tournamentId), tx), normalizeTournament);
  },

  /** @returns {Promise<string>} the new tournament id */
  async create(data, { id, tx } = {}) {
    const valid = validateWrite(tournamentWriteSchema, data, 'tournament');
    const ref = id ? tournaments().doc(id) : tournaments().doc();
    await setDoc(
      ref,
      {
        ...valid,
        startDate: Timestamp.fromDate(valid.startDate),
        endDate: Timestamp.fromDate(valid.endDate),
        registeredTeams: 0,
        status: TOURNAMENT_STATUS.UPCOMING,
        createdAt: FieldValue.serverTimestamp(),
      },
      tx,
    );
    return ref.id;
  },

  /**
   * Holds a seat while a registration is paid (tournament-seats.js); expired holds listed in
   * `prune` are removed in the same write.
   */
  async holdSeat(tournamentId, registrationId, { userUid, expiresAt }, { prune = [], tx } = {}) {
    const patch = { [`holds.${registrationId}`]: { userUid, expiresAt: expiresAt.toISOString() } };
    for (const id of prune) patch[`holds.${id}`] = FieldValue.delete();
    await updateDoc(tournaments().doc(tournamentId), patch, tx);
  },

  /** Releases a registration's seat hold (no-op when it has none). */
  async releaseSeat(tournamentId, registrationId, { tx } = {}) {
    await updateDoc(
      tournaments().doc(tournamentId),
      { [`holds.${registrationId}`]: FieldValue.delete() },
      tx,
    );
  },

  /** Links the tournament to the turf it is played at and that turf's owner. */
  async setTurf(tournamentId, { turfId, ownerId }, { tx } = {}) {
    await updateDoc(tournaments().doc(tournamentId), { turfId, ownerId: ownerId ?? null }, tx);
  },

  async incrementRegisteredTeams(tournamentId, by = 1, { tx } = {}) {
    await updateDoc(
      tournaments().doc(tournamentId),
      { registeredTeams: FieldValue.increment(by) },
      tx,
    );
  },

  /** Teams of a tournament, newest registration first. */
  async listTeams(tournamentId, { tx } = {}) {
    const query = teams(tournamentId).orderBy('registeredAt', 'desc');
    return fromQuery(await readQuery(query, tx), normalizeTeam);
  },

  /** Every team of a tournament, older ones without `registeredAt` included (reminders). */
  async listAllTeams(tournamentId, { tx } = {}) {
    return fromQuery(await readQuery(teams(tournamentId), tx), normalizeTeam);
  },

  /** The team a user registered for this tournament (one per user), or null. */
  async findTeamByUser(tournamentId, uid, { tx } = {}) {
    const query = teams(tournamentId).where('registeredBy', '==', uid).limit(1);
    return fromQuery(await readQuery(query, tx), normalizeTeam)[0] ?? null;
  },

  /** @returns {Promise<string>} the new team id */
  async addTeam(tournamentId, data, { id, tx } = {}) {
    const valid = validateWrite(teamWriteSchema, { ...data, tournamentId }, 'team');
    const ref = id ? teams(tournamentId).doc(id) : teams(tournamentId).doc();
    await setDoc(
      ref,
      { ...valid, createdAt: new Date().toISOString(), registeredAt: FieldValue.serverTimestamp() },
      tx,
    );
    return ref.id;
  },
};

/**
 * `pendingRegistrations/{razorpayOrderId}`: a team registration (registrationId = the Razorpay
 * order id). Created unpaid; kept after payment with `status` registered (+ teamId) or refunded.
 */
export const pendingRegistrationsRepository = {
  async findById(orderId, { tx } = {}) {
    return fromSnapshot(
      await readDoc(pendingRegistrations().doc(orderId), tx),
      normalizePendingRegistration,
    );
  },

  /** A player's registrations, newest first (sorted in memory: no composite index). */
  async listByUser(userUid, { tx } = {}) {
    const snap = await readQuery(pendingRegistrations().where('userUid', '==', userUid), tx);
    return fromQuery(snap, normalizePendingRegistration).sort(
      (a, b) => (b.createdAt?.getTime() ?? 0) - (a.createdAt?.getTime() ?? 0),
    );
  },

  async create(orderId, data, { tx } = {}) {
    const valid = validateWrite(pendingRegistrationWriteSchema, data, 'pending registration');
    await setDoc(
      pendingRegistrations().doc(orderId),
      { ...valid, status: REGISTRATION_STATUS.PENDING, createdAt: new Date().toISOString() },
      tx,
    );
    return orderId;
  },

  async delete(orderId, { tx } = {}) {
    await deleteDoc(pendingRegistrations().doc(orderId), tx);
  },

  /** Marks an outcome, e.g. { status: 'registered', teamId } or { status: 'refunded', refundId }. */
  async update(orderId, patch, { tx } = {}) {
    await updateDoc(pendingRegistrations().doc(orderId), patch, tx);
  },
};
