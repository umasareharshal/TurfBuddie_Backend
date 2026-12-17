/**
 * DEV only: sample Fill My Squad players for building the app screens.
 *
 *   npm run dev:seed-squad
 *
 * Creates three demo players (users/{uid} with some squadStats) and one active listing each in
 * Nagpur for tomorrow (India time), so they stay visible all of today. Listings drop out of
 * browsing once they expire: run it again to refresh them (it replaces the demo players'
 * listings). Browse them with any other login, e.g. `npm run dev:token`, then
 * GET /api/squad/listings?city=Nagpur.
 * Refuses to run unless the service account belongs to TEST_FIREBASE_PROJECT_ID and that
 * project is not production.
 */
/* eslint-disable no-console */
import { config } from '#src/config/index.js';
import { COLLECTIONS, collection } from '#src/infrastructure/collections.js';
import { getFirebaseProjectId } from '#src/infrastructure/firebase.js';
import { fromIst, toIst } from '#src/modules/coaching/trial-time.js';
import { LISTING_STATUS } from '#src/modules/squad/listing.model.js';
import { squadRepository } from '#src/modules/squad/squad.repository.js';
import { usersRepository } from '#src/modules/users/users.repository.js';

import { assertSafeTestProject } from '../tests/integration/support/safety.js';

const DAY_MS = 24 * 60 * 60 * 1000;

// Phones +91900000090x: the integration tests reserve +919000000101-0109 and other numbers,
// and a demo account with one of them makes WhatsApp login tests find an extra account.
const DEMO_PLAYERS = [
  {
    uid: 'demoSquadPlayer000000001',
    name: 'Vikram Rao',
    phone: '+919000000901',
    sport: 'Football',
    from: '18:00',
    to: '22:00',
    area: 'Dharampeth',
    skillLevel: 'intermediate',
    position: 'Goalkeeper',
    note: 'Have my own gloves. Can play 5-a-side or 7-a-side.',
    squadStats: { played: 6, noShows: 0, ratingSum: 27, ratingCount: 6 },
  },
  {
    uid: 'demoSquadPlayer000000002',
    name: 'Kunal Deshpande',
    phone: '+919000000902',
    sport: 'Cricket',
    from: '06:00',
    to: '11:00',
    area: 'Manish Nagar',
    skillLevel: 'pro',
    position: 'All-rounder',
    note: 'Right-arm medium pace, bat in the middle order.',
    squadStats: { played: 11, noShows: 1, ratingSum: 41, ratingCount: 9 },
  },
  {
    uid: 'demoSquadPlayer000000003',
    name: 'Ananya Joshi',
    phone: '+919000000903',
    sport: 'Badminton',
    from: '19:00',
    to: '21:00',
    area: 'Sadar',
    skillLevel: 'beginner',
    position: null,
    note: 'Looking for doubles games, happy to share court cost.',
    squadStats: { played: 0, noShows: 0, ratingSum: 0, ratingCount: 0 },
  },
];

async function main() {
  const projectId = getFirebaseProjectId();
  assertSafeTestProject({ projectId, expectedProjectId: config.test.firebaseProjectId });

  const date = toIst(new Date(Date.now() + DAY_MS)).date; // tomorrow, India time

  for (const p of DEMO_PLAYERS) {
    const availableFrom = fromIst(date, p.from);
    const availableTo = fromIst(date, p.to);
    const old = await collection(COLLECTIONS.SQUAD_LISTINGS).where('userId', '==', p.uid).get();
    for (const d of old.docs) await d.ref.delete();

    await usersRepository.create({
      uid: p.uid,
      name: p.name,
      email: '',
      role: 'user',
      phoneE164: p.phone,
      city: 'Nagpur',
      area: p.area,
      squadStats: p.squadStats,
    });

    const id = squadRepository.newId();
    await squadRepository.create(id, {
      userId: p.uid,
      name: p.name,
      phone: p.phone,
      sport: p.sport,
      city: 'Nagpur',
      area: p.area,
      availableFrom,
      availableTo,
      skillLevel: p.skillLevel,
      position: p.position,
      note: p.note,
      status: LISTING_STATUS.ACTIVE,
      pickedBy: null,
      pickedByName: null,
      pickedAt: null,
      outcome: null,
      rating: null,
      reportedAt: null,
      expiresAt: availableTo,
    });
    console.log(`demo player ${p.name} (${p.sport} ${p.from}-${p.to}) -> squadListings/${id}`);
  }
  console.log(`Done (${projectId}), listed for ${date}. Try GET /api/squad/listings?city=Nagpur`);
}

main().then(
  () => process.exit(0),
  (err) => {
    console.error(err);
    process.exit(1);
  },
);
