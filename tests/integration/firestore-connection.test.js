import { FieldValue, GeoPoint, Timestamp } from 'firebase-admin/firestore';
import { afterEach, describe, expect, it } from 'vitest';

import { config } from '#src/config/index.js';
import { COLLECTIONS, collection } from '#src/infrastructure/collections.js';
import { getDb, getFirebaseProjectId } from '#src/infrastructure/firebase.js';

import { PROTECTED_PROJECT_IDS } from './support/safety.js';

// Scratch documents live in a real collection under clearly fake IDs and are always deleted.
const scratch = (id) => collection(COLLECTIONS.TURFS).doc(`testScratch_${id}`);
const created = [];

afterEach(async () => {
  await Promise.all(created.splice(0).map((ref) => ref.delete()));
});

describe('DEV Firestore connection', () => {
  it('is connected to the DEV project, never production', () => {
    const projectId = getFirebaseProjectId();
    expect(projectId).toBe(config.test.firebaseProjectId);
    expect(PROTECTED_PROJECT_IDS).not.toContain(projectId);
  });

  it('uses the production collection names', () => {
    expect(collection(COLLECTIONS.TURFS).path).toBe('Turfs');
    expect(collection(COLLECTIONS.LOYALTY_POINTS).path).toBe('loyalty_points');
  });

  it('writes, reads, updates and deletes a document with Firestore types', async () => {
    const ref = scratch('roundTrip');
    created.push(ref);
    const when = Timestamp.fromDate(new Date('2026-05-23T09:00:00Z'));

    await ref.set({ name: 'scratch', at: when, where: new GeoPoint(21.1, 79.1), tags: ['a'] });
    await ref.update({ tags: FieldValue.arrayUnion('b'), updatedAt: FieldValue.serverTimestamp() });

    const data = (await ref.get()).data();
    expect(data.name).toBe('scratch');
    expect(data.at).toBeInstanceOf(Timestamp);
    expect(data.at.toDate().toISOString()).toBe('2026-05-23T09:00:00.000Z');
    expect(data.where).toBeInstanceOf(GeoPoint);
    expect(data.tags).toEqual(['a', 'b']);
    expect(data.updatedAt).toBeInstanceOf(Timestamp);

    await ref.delete();
    expect((await ref.get()).exists).toBe(false);
  });

  it('runs concurrent transactions without losing updates', async () => {
    const ref = scratch('counter');
    created.push(ref);
    await ref.set({ value: 0 });

    const increment = () =>
      getDb().runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        tx.update(ref, { value: snap.data().value + 1 });
      });
    await Promise.all(Array.from({ length: 5 }, increment));

    expect((await ref.get()).data().value).toBe(5);
  });
});
