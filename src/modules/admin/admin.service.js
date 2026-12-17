import { Timestamp } from 'firebase-admin/firestore';

import { toDate, toIsoString } from '#src/core/db/dates.js';
import { runTransaction } from '#src/core/db/transaction.js';
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from '#src/core/errors/index.js';
import { authAccounts, isFirebaseAuthError } from '#src/modules/auth/auth-accounts.js';
import { inferSlotDate } from '#src/modules/bookings/booking-date.js';
import { bookingsRepository } from '#src/modules/bookings/bookings.repository.js';
import { ownersRepository } from '#src/modules/owners/owners.repository.js';
import { turfsRepository } from '#src/modules/turfs/turfs.repository.js';
import { usersRepository } from '#src/modules/users/users.repository.js';

const createdAtMillis = (entity) => toDate(entity.raw.createdAt)?.getTime() ?? 0;

/** Firestore part of owner creation; the Firebase account already exists. */
async function saveOwnerProfile(uid, { name, email, profile, turfIds }) {
  await runTransaction(async (tx) => {
    const turfs = await Promise.all(turfIds.map((id) => turfsRepository.findById(id, { tx })));
    const missing = turfIds.filter((_, i) => !turfs[i]);
    if (missing.length) throw new BadRequestError(`Turf not found: ${missing.join(', ')}`);

    await ownersRepository.create(
      {
        uid,
        name,
        email,
        role: 'owner',
        emailVerified: false,
        createdBy: 'admin',
        createdAt: Timestamp.now(),
        ...profile,
      },
      { tx },
    );
    for (const turfId of turfIds) {
      await turfsRepository.update(turfId, { ownerId: uid }, { tx });
    }
  });
}

export const adminService = {
  /** Owners with their turfs, newest first. */
  async listOwners() {
    const [owners, turfs] = await Promise.all([ownersRepository.list(), turfsRepository.list()]);
    const turfsByOwner = new Map();
    for (const turf of turfs) {
      if (!turf.ownerId) continue;
      const list = turfsByOwner.get(turf.ownerId) ?? [];
      list.push({ id: turf.id, name: turf.name || 'Unnamed turf' });
      turfsByOwner.set(turf.ownerId, list);
    }
    return owners
      .map((owner) => ({
        uid: owner.id,
        name: owner.raw.name || 'Unknown',
        email: owner.raw.email || '',
        mobile: owner.raw.mobile || '',
        city: owner.raw.city || '',
        createdBy: owner.raw.createdBy || 'self',
        createdAt: toIsoString(owner.raw.createdAt),
        turfs: turfsByOwner.get(owner.id) ?? [],
      }))
      .sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? ''));
  },

  /**
   * Creates an owner: Firebase account (email + password) with the `role: "owner"` claim,
   * the owners/{uid} profile, and assigns the given turfs. If saving the profile fails, the
   * new account is deleted again so the email can be reused.
   */
  async createOwner({ name, email, password, turfIds, ...profileFields }) {
    let account;
    try {
      account = await authAccounts.create({
        email,
        password,
        displayName: name,
        emailVerified: false,
      });
    } catch (err) {
      if (isFirebaseAuthError(err, 'auth/email-already-exists')) {
        throw new ConflictError('An account with this email already exists');
      }
      if (
        isFirebaseAuthError(err, 'auth/invalid-password') ||
        isFirebaseAuthError(err, 'auth/invalid-email')
      ) {
        throw new BadRequestError(err.message);
      }
      throw err;
    }

    const uid = account.uid;
    const profile = Object.fromEntries(
      Object.entries(profileFields).filter(([, v]) => v !== undefined),
    );
    const uniqueTurfIds = [...new Set(turfIds)];
    try {
      await authAccounts.setCustomClaims(uid, { role: 'owner' });
      await saveOwnerProfile(uid, { name, email, profile, turfIds: uniqueTurfIds });
    } catch (err) {
      await authAccounts.delete(uid).catch(() => {});
      throw err;
    }

    return {
      uid,
      name,
      email,
      mobile: profile.mobile || '',
      city: profile.city || '',
      createdBy: 'admin',
      createdAt: new Date().toISOString(),
      turfIds: uniqueTurfIds,
    };
  },

  /** Owners and players in one list, newest first (old response shape). */
  async listAllUsers() {
    const [owners, users] = await Promise.all([ownersRepository.list(), usersRepository.list()]);
    const row = (entity, type) => ({
      uid: entity.id,
      name: entity.raw.name || 'Unknown',
      email: entity.raw.email || '',
      type,
      createdAt: entity.raw.createdAt,
      mobile: entity.raw.mobile || '',
      city: entity.raw.city || '',
      emailVerified: entity.raw.emailVerified || false,
    });
    return [
      ...owners.map((o) => ({ entity: o, row: row(o, 'owner') })),
      ...users.map((u) => ({ entity: u, row: row(u, 'user') })),
    ]
      .sort((a, b) => createdAtMillis(b.entity) - createdAtMillis(a.entity))
      .map(({ row: r }) => r);
  },

  /**
   * A player's bookings split into upcoming and past by the day they are PLAYED (the old
   * route used the booking time). `date` = play date, `bookedAt` = when it was booked.
   */
  async userBookings(uid, now = new Date()) {
    const todayStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    const bookings = (await bookingsRepository.listByUser(uid)).map((b) => {
      const date = inferSlotDate(b.monthSlot, b.bookingDate) ?? b.bookingDate ?? null;
      return {
        id: b.transactionId || `${b.turfId}-${b.bookingDate?.getTime() ?? 0}`,
        turfId: b.turfId,
        turfName: b.turfName,
        timeSlot: b.timeSlot,
        price: b.price,
        date,
        bookedAt: b.bookingDate,
        monthSlot: b.monthSlot,
        daySlot: b.daySlot,
        status: b.status,
        transactionId: b.transactionId,
        paid: b.paid,
        payout: b.payout,
        commission: b.commission,
      };
    });
    const time = (b) => b.date?.getTime() ?? 0;
    return {
      upcomingBookings: bookings
        .filter((b) => time(b) >= todayStart)
        .sort((a, b) => time(a) - time(b)),
      pastBookings: bookings.filter((b) => time(b) < todayStart).sort((a, b) => time(b) - time(a)),
      totalBookings: bookings.length,
    };
  },

  /** Sets a new password and signs the user out everywhere. Admin accounts are refused. */
  async resetPassword(uid, password) {
    const account = await authAccounts.findByUid(uid);
    if (!account) throw new NotFoundError('User not found');
    if (account.customClaims?.admin === true) {
      throw new ForbiddenError('Admin passwords cannot be reset here.');
    }
    await authAccounts.update(uid, { password });
    await authAccounts.revokeSessions(uid);
  },
};
