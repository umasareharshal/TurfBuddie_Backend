/**
 * Repository tests against the DEV Firebase project (production collection names).
 * Reads use the seeded fake dataset; writes only touch documents with fake `test...` ids,
 * which are deleted afterwards, and the seeded dataset is reset at the end.
 */
import { Timestamp } from 'firebase-admin/firestore';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { runTransaction } from '#src/core/db/transaction.js';
import { InvalidWriteError } from '#src/core/db/write-validation.js';
import { NotFoundError } from '#src/core/errors/index.js';
import { COLLECTIONS, SUBCOLLECTIONS, collection } from '#src/infrastructure/collections.js';
import { adminsRepository } from '#src/modules/admins/admins.repository.js';
import { bookingsRepository } from '#src/modules/bookings/bookings.repository.js';
import { loyaltyRepository } from '#src/modules/loyalty/loyalty.repository.js';
import { ownersRepository } from '#src/modules/owners/owners.repository.js';
import { referralsRepository } from '#src/modules/referrals/referrals.repository.js';
import {
  pendingRegistrationsRepository,
  tournamentsRepository,
} from '#src/modules/tournaments/tournaments.repository.js';
import { turfsRepository } from '#src/modules/turfs/turfs.repository.js';
import { usersRepository } from '#src/modules/users/users.repository.js';

import { FAKE, seedDataset } from '../fixtures/firestore-fixtures.js';

const NEW = Object.freeze({
  TURF: 'testTurfIdCreated0000001',
  USER: 'testUserUidCreated000001',
  OWNER: 'testOwnerUidCreated00001',
  HISTORY: 'testLoyaltyHistoryNew001',
  REFERRAL: 'testReferralNew000000001',
  TOURNAMENT: 'testTournamentIdNew00001',
  TEAM: 'testTeamNew0000000000001',
  REGISTRATION: 'order_TEST0000000098',
});

const createdRefs = () => [
  collection(COLLECTIONS.TURFS).doc(NEW.TURF),
  collection(COLLECTIONS.USERS).doc(NEW.USER),
  collection(COLLECTIONS.OWNERS).doc(NEW.OWNER),
  collection(COLLECTIONS.LOYALTY_HISTORY).doc(NEW.HISTORY),
  collection(COLLECTIONS.REFERRALS).doc(NEW.REFERRAL),
  collection(COLLECTIONS.TOURNAMENTS)
    .doc(FAKE.TOURNAMENT_ID)
    .collection(SUBCOLLECTIONS.TOURNAMENT_TEAMS)
    .doc(NEW.TEAM),
  collection(COLLECTIONS.TOURNAMENTS).doc(NEW.TOURNAMENT),
  collection(COLLECTIONS.PENDING_REGISTRATIONS).doc(NEW.REGISTRATION),
];

beforeAll(async () => {
  await seedDataset();
});

afterAll(async () => {
  await Promise.all(createdRefs().map((ref) => ref.delete()));
  await seedDataset(); // undo changes made to seeded documents
});

describe('turfsRepository', () => {
  it('finds turfs by id, owner and listing', async () => {
    const turf = await turfsRepository.findById(FAKE.TURF_ID);
    expect(turf).toMatchObject({ id: FAKE.TURF_ID, name: 'Test Turf Alpha', price: 800 });
    expect(turf.bookingCount).toBe(6);
    expect(turf.raw.timeSlots).toHaveLength(6); // raw document still available

    expect(await turfsRepository.findById('testTurfIdDoesNotExist01')).toBeNull();
    expect((await turfsRepository.listByOwner(FAKE.OWNER_UID)).map((t) => t.id)).toEqual([
      FAKE.TURF_ID,
    ]);

    const all = await turfsRepository.list();
    expect(all.map((t) => t.id)).toEqual(
      expect.arrayContaining([FAKE.TURF_ID, FAKE.LEGACY_TURF_ID]),
    );
    const active = await turfsRepository.list({ activeOnly: true });
    expect(active.map((t) => t.id)).not.toContain(FAKE.LEGACY_TURF_ID);
  });

  it('creates and updates a turf, rejecting unknown fields', async () => {
    await turfsRepository.create(
      { name: 'Test Created Turf', address: '3 New Road', price: 700, active: true },
      { id: NEW.TURF },
    );
    await turfsRepository.update(NEW.TURF, { price: 750 });

    const turf = await turfsRepository.findById(NEW.TURF);
    expect(turf).toMatchObject({ price: 750, active: true, bookingCount: 0 });
    expect(turf.createdAt).toBeInstanceOf(Date);

    await expect(turfsRepository.update(NEW.TURF, { timeSlots: [] })).rejects.toBeInstanceOf(
      InvalidWriteError,
    );
  });
});

describe('bookingsRepository', () => {
  it('lists bookings of a turf by date, matching monthSlot like the old code', async () => {
    const all = await bookingsRepository.listByTurf(FAKE.TURF_ID);
    expect(all).toHaveLength(6);

    const may23 = await bookingsRepository.listByTurfAndDate(FAKE.TURF_ID, '2026-05-23');
    expect(may23.map((b) => b.status).sort()).toEqual(['cancelled', 'confirmed', 'confirmed']);
    const may23Blocking = await bookingsRepository.listByTurfAndDate(FAKE.TURF_ID, '2026-05-23', {
      blockingOnly: true,
    });
    expect(may23Blocking).toHaveLength(2);

    const may24 = await bookingsRepository.listByTurfAndDate(FAKE.TURF_ID, '2026-05-24');
    expect(may24.map((b) => b.status).sort()).toEqual(['booked_offline', 'confirmed']);
  });

  it('finds the booking blocking a slot, ignoring cancelled ones', async () => {
    const taken = await bookingsRepository.findBlockingBooking(
      FAKE.TURF_ID,
      '2026-05-23',
      '9 AM - 10 AM',
    );
    expect(taken?.transactionId).toBe('pay_TEST0000000001');
    expect(
      await bookingsRepository.findBlockingBooking(FAKE.TURF_ID, '2026-05-23', '8 PM - 9 PM'),
    ).toBeNull();
  });

  it('lists a user’s bookings across turfs with the turf name', async () => {
    const mine = await bookingsRepository.listByUser(FAKE.USER_UID);
    expect(mine.length).toBe(3);
    expect(mine.every((b) => b.turfId === FAKE.TURF_ID && b.turfName === 'Test Turf Alpha')).toBe(
      true,
    );
  });

  it('appends a booking in a transaction after checking the slot, then removes it', async () => {
    const date = '2026-06-01';
    const slot = '6 AM - 7 AM';

    await runTransaction(async (tx) => {
      const existing = await bookingsRepository.findBlockingBooking(FAKE.TURF_ID, date, slot, {
        tx,
      });
      expect(existing).toBeNull();
      await bookingsRepository.append(
        FAKE.TURF_ID,
        [
          {
            turfId: FAKE.TURF_ID,
            timeSlot: slot,
            daySlot: 'Monday',
            monthSlot: '1 Jun',
            status: 'blocked',
            source: 'admin',
            bookingDate: Timestamp.now(),
          },
        ],
        { tx },
      );
    });
    expect(await bookingsRepository.findBlockingBooking(FAKE.TURF_ID, date, slot)).not.toBeNull();

    const remaining = await bookingsRepository.replace(FAKE.TURF_ID, (stored) =>
      stored.filter((b) => !(b.monthSlot === '1 Jun' && b.timeSlot === slot)),
    );
    expect(remaining).toHaveLength(6);
    expect(await bookingsRepository.findBlockingBooking(FAKE.TURF_ID, date, slot)).toBeNull();
  });

  it('refuses invalid bookings and unknown turfs', async () => {
    await expect(
      bookingsRepository.append(FAKE.TURF_ID, [{ turfId: FAKE.TURF_ID, status: 'Confirmed' }]),
    ).rejects.toBeInstanceOf(InvalidWriteError);
    await expect(bookingsRepository.listByTurf('testTurfIdDoesNotExist01')).rejects.toBeInstanceOf(
      NotFoundError,
    );
  });
});

describe('usersRepository', () => {
  it('finds users by id, referral code and phone in any stored field', async () => {
    expect((await usersRepository.findById(FAKE.USER_UID))?.name).toBe('Test User');
    expect((await usersRepository.findByReferralCode('testcode1'))?.id).toBe(FAKE.USER_UID);
    expect((await usersRepository.findByPhone('+91 00000 00001'))?.id).toBe(FAKE.USER_UID);
    // legacy user keeps the number in `phoneNumber`
    expect((await usersRepository.findByPhone('0000000002'))?.id).toBe(FAKE.LEGACY_USER_UID);
    expect(await usersRepository.findByPhone('123')).toBeNull();
  });

  it('creates and updates a user profile', async () => {
    await usersRepository.create({ uid: NEW.USER, name: 'Test Created User', role: 'user' });
    await usersRepository.update(NEW.USER, { city: 'Nagpur' });
    const user = await usersRepository.findById(NEW.USER);
    expect(user).toMatchObject({ name: 'Test Created User', city: 'Nagpur', role: 'user' });
    expect(user.createdAt).toBeInstanceOf(Date);
  });
});

describe('ownersRepository and adminsRepository', () => {
  it('finds owners by id and email (case-insensitive)', async () => {
    expect((await ownersRepository.findByEmail('  TEST.OWNER@example.com '))?.id).toBe(
      FAKE.OWNER_UID,
    );
    const legacy = await ownersRepository.findById(FAKE.LEGACY_OWNER_UID);
    expect(legacy.legacyTurfIds).toEqual([FAKE.LEGACY_TURF_ID]);
  });

  it('creates owners without ever storing a password', async () => {
    await expect(
      ownersRepository.create({ uid: NEW.OWNER, name: 'X', email: 'x@example.com', password: 'p' }),
    ).rejects.toBeInstanceOf(InvalidWriteError);

    await ownersRepository.create({
      uid: NEW.OWNER,
      name: 'Test New Owner',
      email: 'New@Example.com',
    });
    const owner = await ownersRepository.findById(NEW.OWNER);
    expect(owner).toMatchObject({ email: 'new@example.com', role: 'owner' });
  });

  it('reads admins', async () => {
    const admin = await adminsRepository.findById(FAKE.ADMIN_UID);
    expect(admin.createdAt).toBeInstanceOf(Date);
  });
});

describe('loyaltyRepository and referralsRepository', () => {
  it('changes a balance and logs history atomically', async () => {
    await runTransaction(async (tx) => {
      const { balance } = await loyaltyRepository.getBalance(FAKE.USER_UID, { tx });
      await loyaltyRepository.setBalance(FAKE.USER_UID, balance + 25, { tx });
      await loyaltyRepository.addHistory(
        { userId: FAKE.USER_UID, amount: 25, type: 'credit', reason: 'Turf booking' },
        { id: NEW.HISTORY, tx },
      );
    });

    expect(await loyaltyRepository.getBalance(FAKE.USER_UID)).toEqual({
      exists: true,
      balance: 150,
    });
    const history = await loyaltyRepository.listHistory(FAKE.USER_UID);
    expect(history.map((h) => h.id)).toEqual([NEW.HISTORY, 'testLoyaltyHistory000001']); // newest first
    expect(await loyaltyRepository.getBalance('testUserUidNoAccount0001')).toEqual({
      exists: false,
      balance: 0,
    });
  });

  it('increments balances without a read and stores referrals', async () => {
    await loyaltyRepository.incrementBalance(FAKE.USER_UID, 100);
    expect((await loyaltyRepository.getBalance(FAKE.USER_UID)).balance).toBe(250);

    await referralsRepository.create(
      { referrerId: FAKE.USER_UID, refereeId: NEW.USER, code: 'TESTCODE1', status: 'completed' },
      { id: NEW.REFERRAL },
    );
    expect((await referralsRepository.findByReferee(NEW.USER))?.id).toBe(NEW.REFERRAL);
    expect((await referralsRepository.listByReferrer(FAKE.USER_UID)).length).toBe(2);
  });
});

describe('tournamentsRepository', () => {
  it('lists tournaments and their teams', async () => {
    const list = await tournamentsRepository.list();
    expect(list.map((t) => t.id)).toContain(FAKE.TOURNAMENT_ID);
    const teams = await tournamentsRepository.listTeams(FAKE.TOURNAMENT_ID);
    expect(teams[0]).toMatchObject({ teamName: 'Test Strikers' });
  });

  it('creates a tournament, registers a team and counts it', async () => {
    await tournamentsRepository.create(
      {
        name: 'Test New Cup',
        description: 'Fake',
        image: 'https://example.com/x.jpg',
        sport: 'football',
        venue: 'Test Turf Alpha',
        rules: '',
        teamSize: 5,
        maxTeams: 8,
        registrationFee: 1000,
        startDate: new Date('2026-12-01'),
        endDate: new Date('2026-12-02'),
      },
      { id: NEW.TOURNAMENT },
    );
    const created = await tournamentsRepository.findById(NEW.TOURNAMENT);
    expect(created).toMatchObject({ status: 'upcoming', registeredTeams: 0, sport: 'football' });

    const team = {
      teamName: 'Test New Team',
      captainName: 'Test Captain',
      captainPhone: FAKE.PHONE,
      amount: 2100,
      players: [{ name: 'Test P', phone: '' }],
    };
    await pendingRegistrationsRepository.create(NEW.REGISTRATION, {
      ...team,
      tournamentId: FAKE.TOURNAMENT_ID,
    });
    await runTransaction(async (tx) => {
      const pending = await pendingRegistrationsRepository.findById(NEW.REGISTRATION, { tx });
      await tournamentsRepository.addTeam(FAKE.TOURNAMENT_ID, team, { id: NEW.TEAM, tx });
      await tournamentsRepository.incrementRegisteredTeams(pending.tournamentId, 1, { tx });
      await pendingRegistrationsRepository.delete(NEW.REGISTRATION, { tx });
    });

    expect((await tournamentsRepository.findById(FAKE.TOURNAMENT_ID)).registeredTeams).toBe(2);
    expect((await tournamentsRepository.listTeams(FAKE.TOURNAMENT_ID)).map((t) => t.id)[0]).toBe(
      NEW.TEAM,
    );
    expect(await pendingRegistrationsRepository.findById(NEW.REGISTRATION)).toBeNull();
  });
});
