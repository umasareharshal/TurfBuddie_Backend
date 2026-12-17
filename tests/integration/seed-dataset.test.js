import { Timestamp } from 'firebase-admin/firestore';
import { beforeAll, describe, expect, it } from 'vitest';

import { COLLECTIONS, SUBCOLLECTIONS, collection } from '#src/infrastructure/collections.js';

import { FAKE, seedDataset } from '../fixtures/firestore-fixtures.js';

/**
 * Seeds the fake dataset into DEV and checks it reads back with the production shapes
 * (including legacy variants) that repositories have to handle.
 */
describe('fake dataset in DEV Firestore', () => {
  beforeAll(async () => {
    await seedDataset();
  });

  it('stores bookings inside Turfs.timeSlots with every production variant', async () => {
    const turf = (await collection(COLLECTIONS.TURFS).doc(FAKE.TURF_ID).get()).data();
    const statuses = turf.timeSlots.map((slot) => slot.status);

    expect(statuses).toEqual(
      expect.arrayContaining(['confirmed', 'Confirmed', 'booked_offline', 'blocked', 'cancelled']),
    );
    expect(turf.timeSlots.some((slot) => 'commision' in slot)).toBe(true);
    expect(turf.timeSlots.some((slot) => typeof slot.bookingDate === 'string')).toBe(true);
    expect(turf.timeSlots.some((slot) => slot.bookingDate instanceof Timestamp)).toBe(true);
    expect(turf.timeSlots.some((slot) => slot.splitGroupId === FAKE.SPLIT_GROUP_ID)).toBe(true);
  });

  it('keeps the legacy turf shape (price as string, no owner)', async () => {
    const turf = (await collection(COLLECTIONS.TURFS).doc(FAKE.LEGACY_TURF_ID).get()).data();
    expect(typeof turf.price).toBe('string');
    expect(turf.ownerId).toBeUndefined();
    expect(turf.timeSlots).toBeUndefined();
  });

  it('can query bookings-related collections by field', async () => {
    const ownerTurfs = await collection(COLLECTIONS.TURFS)
      .where('ownerId', '==', FAKE.OWNER_UID)
      .get();
    expect(ownerTurfs.docs.map((d) => d.id)).toEqual([FAKE.TURF_ID]);

    const history = await collection(COLLECTIONS.LOYALTY_HISTORY)
      .where('userId', '==', FAKE.USER_UID)
      .get();
    expect(history.size).toBe(1);
  });

  it('stores users and owners in both current and legacy shapes', async () => {
    const legacyUser = (await collection(COLLECTIONS.USERS).doc(FAKE.LEGACY_USER_UID).get()).data();
    expect(legacyUser.uid).toBeUndefined();
    expect(legacyUser.phoneNumber).toBe(FAKE.PHONE_2);
    expect(legacyUser.mobile).toBeNull();

    const legacyOwner = (
      await collection(COLLECTIONS.OWNERS).doc(FAKE.LEGACY_OWNER_UID).get()
    ).data();
    expect(legacyOwner.turfID).toBe(FAKE.LEGACY_TURF_ID);
    expect(legacyOwner.password).toBeUndefined();
  });

  it('stores tournament teams in the Tournaments/{id}/teams subcollection', async () => {
    const teams = await collection(COLLECTIONS.TOURNAMENTS)
      .doc(FAKE.TOURNAMENT_ID)
      .collection(SUBCOLLECTIONS.TOURNAMENT_TEAMS)
      .get();
    expect(teams.size).toBe(1);
    expect(teams.docs[0].data().players.some((p) => 'Phone' in p)).toBe(true);
  });
});
