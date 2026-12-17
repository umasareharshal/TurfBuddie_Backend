/**
 * DEV only: sample coaching data for building the app screens.
 *
 *   npm run dev:seed-coaching
 *
 * Creates the sports Cricket, Football and Badminton (if missing) and approved demo coaches,
 * without files: three in Nagpur and five in Pune, one per area. Each gets demo plans (a group
 * batch at their venue and/or one-to-one @Home) and a ₹300 per student per month commission. Trials are
 * paid for the coaches in DEMO_TRIAL_PRICES and free for the rest. The first one (Rohan) is linked to the fake login
 * FAKE.COACH_UID: `npm run dev:token -- --as coach` gives a token for /api/coaches/me. Running it again replaces the demo coaches.
 * Demo coaches use emails ending in @demo.turfbuddie.test. Refuses to run unless the service
 * account belongs to TEST_FIREBASE_PROJECT_ID and that project is not production.
 */
/* eslint-disable no-console */
import { config } from '#src/config/index.js';
import { COLLECTIONS, collection } from '#src/infrastructure/collections.js';
import { getFirebaseProjectId } from '#src/infrastructure/firebase.js';
import { coachesRepository } from '#src/modules/coaching/coaches.repository.js';
import { areasOfCoach, coachingCatalog } from '#src/modules/coaching/coaching-catalog.service.js';
import { venueKey } from '#src/modules/coaching/coach-views.js';
import { COACH_SOURCE, COACH_STATUS, slugify } from '#src/modules/coaching/coaching.model.js';
import { coachingSportsRepository } from '#src/modules/coaching/coaching-sports.repository.js';
import { plansRepository } from '#src/modules/coaching/plans.repository.js';

import { FAKE } from '../tests/fixtures/firestore-fixtures.js';
import { assertSafeTestProject } from '../tests/integration/support/safety.js';

const DEMO_DOMAIN = '@demo.turfbuddie.test';

// Trial price per demo coach in rupees: these coaches have paid trials, everyone else is free.
// Mixes venue and @Home slots so both paid flows can be tried.
const DEMO_TRIAL_PRICES = Object.freeze({
  'Rohan Kulkarni': 299, // Nagpur, venue + @Home, linked to FAKE.COACH_UID
  'Aditya Joshi': 499, // Pune, venue
  'Priya Deshmukh': 199, // Pune, venue + @Home
  'Neha Kulkarni': 399, // Pune, @Home only
});

const SPORTS = [
  { id: 'cricket', name: 'Cricket', order: 1 },
  { id: 'football', name: 'Football', order: 2 },
  { id: 'badminton', name: 'Badminton', order: 3 },
];

const venue = (name, area) => ({ type: 'other', turfId: null, name, address: null, area });

/**
 * Demo trial slots: a weekend group trial at the coach's first venue (6 places), a weekday
 * evening one-to-one trial there, and a Tue/Thu @Home trial for coaches who come home.
 */
function demoTrialSlots(profile, price, now) {
  const at = now.toISOString();
  const base = {
    active: true,
    durationMinutes: 60,
    sportId: profile.sportIds[0],
    price,
    ageGroups: profile.ageGroups,
    skillLevels: [],
    validFrom: null,
    validUntil: null,
    cancelledDates: [],
    createdAt: at,
    updatedAt: at,
  };
  const slots = [];
  const [first] = profile.venues;
  if (profile.modes.includes('venue') && first) {
    const key = venueKey(first);
    slots.push(
      {
        ...base,
        id: 'ts_demo_weekend',
        days: ['sat', 'sun'],
        start: '07:00',
        mode: 'venue',
        venueKey: key,
        capacity: 6,
        note: 'Group trial. Bring sports shoes and water.',
      },
      {
        ...base,
        id: 'ts_demo_evening',
        days: ['mon', 'tue', 'wed', 'thu', 'fri'],
        start: '18:00',
        mode: 'venue',
        venueKey: key,
        capacity: 1,
        note: null,
      },
    );
  }
  if (profile.modes.includes('home')) {
    slots.push({
      ...base,
      id: 'ts_demo_home',
      days: ['tue', 'thu'],
      start: '17:00',
      mode: 'home',
      venueKey: null,
      capacity: 1,
      note: null,
    });
  }
  return slots;
}

const DEMO_COACHES = [
  {
    city: 'Nagpur',
    name: 'Rohan Kulkarni',
    gender: 'male',
    sportIds: ['cricket'],
    experienceYears: 8,
    bio: 'Former Vidarbha U-19 player. Batting technique and match temperament.',
    languages: ['Hindi', 'Marathi', 'English'],
    ageGroups: ['kids', 'teens', 'adults'],
    modes: ['venue', 'home'],
    area: 'Dharampeth',
    venues: [venue('Dharampeth Cricket Ground', 'Dharampeth')],
    homeWholeCity: false,
    homeAreas: ['Dharampeth', 'Civil Lines', 'Ramdaspeth'],
    prices: [
      { mode: 'venue', format: 'group', pricePerMonth: 2500 },
      { mode: 'home', format: 'one_to_one', pricePerMonth: 6000 },
    ],
    featured: true,
    featuredRank: 1,
  },
  {
    city: 'Nagpur',
    name: 'Sneha Patil',
    gender: 'female',
    sportIds: ['badminton'],
    experienceYears: 6,
    bio: 'Certified badminton coach for kids and adults. Footwork first.',
    languages: ['Marathi', 'English'],
    ageGroups: ['kids', 'adults'],
    modes: ['venue'],
    area: 'Manish Nagar',
    venues: [venue('Shuttle Point Academy Court', 'Manish Nagar')],
    homeWholeCity: false,
    homeAreas: [],
    prices: [
      { mode: 'venue', format: 'group', pricePerMonth: 2000 },
      { mode: 'venue', format: 'one_to_one', pricePerMonth: 4500 },
    ],
    featured: false,
    featuredRank: null,
  },
  {
    city: 'Nagpur',
    name: 'Arjun Mehta',
    gender: 'male',
    sportIds: ['football', 'cricket'],
    experienceYears: 12,
    bio: 'AIFF D-licence coach. Fitness and fundamentals for teens.',
    languages: ['Hindi', 'English'],
    ageGroups: ['teens'],
    modes: ['home'],
    area: 'Sadar',
    venues: [],
    homeWholeCity: true,
    homeAreas: [],
    prices: [{ mode: 'home', format: 'group', pricePerMonth: 3000 }],
    featured: false,
    featuredRank: null,
  },
  // Pune: one coach per area.
  {
    city: 'Pune',
    name: 'Aditya Joshi',
    gender: 'male',
    sportIds: ['cricket'],
    experienceYears: 10,
    bio: 'Former state-level fast bowler. Bowling action and fielding drills.',
    languages: ['Marathi', 'Hindi', 'English'],
    ageGroups: ['teens', 'adults'],
    modes: ['venue'],
    area: 'Kothrud',
    venues: [venue('Kothrud Cricket Academy', 'Kothrud')],
    homeWholeCity: false,
    homeAreas: [],
    prices: [
      { mode: 'venue', format: 'group', pricePerMonth: 3000 },
      { mode: 'venue', format: 'one_to_one', pricePerMonth: 7000 },
    ],
    featured: true,
    featuredRank: 2,
  },
  {
    city: 'Pune',
    name: 'Priya Deshmukh',
    gender: 'female',
    sportIds: ['badminton'],
    experienceYears: 7,
    bio: 'State-level player. Patient coaching for young beginners.',
    languages: ['Marathi', 'English'],
    ageGroups: ['kids', 'teens'],
    modes: ['venue', 'home'],
    area: 'Baner',
    venues: [venue('Baner Shuttle Arena', 'Baner')],
    homeWholeCity: false,
    homeAreas: ['Baner', 'Balewadi'],
    prices: [
      { mode: 'venue', format: 'group', pricePerMonth: 2200 },
      { mode: 'home', format: 'one_to_one', pricePerMonth: 5500 },
    ],
    featured: false,
    featuredRank: null,
  },
  {
    city: 'Pune',
    name: 'Rahul Shinde',
    gender: 'male',
    sportIds: ['football'],
    experienceYears: 5,
    bio: 'Licensed football coach. Small-sided games and ball control.',
    languages: ['Hindi', 'Marathi', 'English'],
    ageGroups: ['kids', 'teens'],
    modes: ['venue'],
    area: 'Viman Nagar',
    venues: [venue('Viman Nagar Football Turf', 'Viman Nagar')],
    homeWholeCity: false,
    homeAreas: [],
    prices: [{ mode: 'venue', format: 'group', pricePerMonth: 1800 }],
    featured: false,
    featuredRank: null,
  },
  {
    city: 'Pune',
    name: 'Neha Kulkarni',
    gender: 'female',
    sportIds: ['football', 'badminton'],
    experienceYears: 4,
    bio: 'Fitness-first coach for adults getting back into sport.',
    languages: ['English', 'Hindi'],
    ageGroups: ['adults'],
    modes: ['home'],
    area: 'Hadapsar',
    venues: [],
    homeWholeCity: true,
    homeAreas: [],
    prices: [{ mode: 'home', format: 'one_to_one', pricePerMonth: 5000 }],
    featured: false,
    featuredRank: null,
  },
  {
    city: 'Pune',
    name: 'Sameer Pawar',
    gender: 'male',
    sportIds: ['cricket', 'football'],
    experienceYears: 15,
    bio: 'Senior multi-sport coach. Batting, footwork and match fitness.',
    languages: ['Marathi', 'Hindi'],
    ageGroups: ['kids', 'teens', 'adults'],
    modes: ['venue', 'home'],
    area: 'Aundh',
    venues: [venue('Aundh Sports Ground', 'Aundh')],
    homeWholeCity: false,
    homeAreas: ['Aundh', 'Pashan'],
    prices: [
      { mode: 'venue', format: 'group', pricePerMonth: 2800 },
      { mode: 'home', format: 'one_to_one', pricePerMonth: 6500 },
    ],
    featured: false,
    featuredRank: null,
  },
];

/** TurfBuddie commission on demo coaches: ₹ per student per month. */
const DEMO_COMMISSION = 300;

/**
 * Demo plans: a group batch (Mon, Wed, Fri 06:00, inside the demo weekly hours) at the coach's
 * first venue, and a one-to-one @Home plan (2 sessions a week) for coaches who come home.
 */
function plansFor(coach) {
  const priceOf = (mode, format) =>
    coach.prices.find((p) => p.mode === mode && p.format === format)?.pricePerMonth ??
    coach.prices.find((p) => p.mode === mode)?.pricePerMonth;
  const lengths = (monthly) => [
    { months: 1, price: monthly },
    { months: 3, price: Math.round(monthly * 3 * 0.93) },
  ];
  const plans = [];
  const first = coach.venues[0];
  if (coach.modes.includes('venue') && first) {
    plans.push({
      name: 'Morning batch',
      description: `${coach.sportIds[0]} basics and match practice in a small group.`,
      sportId: coach.sportIds[0],
      format: 'group',
      mode: 'venue',
      venue: {
        key: `other:${slugify(first.name)}`,
        type: 'other',
        turfId: null,
        name: first.name,
        address: null,
        area: first.area,
      },
      sessionsPerWeek: 3,
      sessionMinutes: 60,
      schedule: ['mon', 'wed', 'fri'].map((day) => ({ day, start: '06:00' })),
      capacity: 12,
      prices: lengths(priceOf('venue', 'group') ?? 2000),
      active: true,
    });
  }
  if (coach.modes.includes('home')) {
    plans.push({
      name: 'Personal coaching @Home',
      description: 'One-to-one sessions at your home; pick two weekly slots.',
      sportId: coach.sportIds[0],
      format: 'one_to_one',
      mode: 'home',
      venue: null,
      sessionsPerWeek: 2,
      sessionMinutes: 60,
      schedule: [],
      capacity: 1,
      prices: lengths(priceOf('home', 'one_to_one') ?? priceOf('home', 'group') ?? 5000),
      active: true,
    });
  }
  return plans;
}

async function main() {
  const projectId = getFirebaseProjectId();
  assertSafeTestProject({ projectId, expectedProjectId: config.test.firebaseProjectId });

  for (const sport of SPORTS) {
    if (!(await coachingSportsRepository.findById(sport.id))) {
      await coachingSportsRepository.create(sport.id, {
        name: sport.name,
        active: true,
        order: sport.order,
      });
      console.log(`sport ${sport.id} created`);
    }
  }

  const existing = await collection(COLLECTIONS.COACHES).get();
  for (const doc of existing.docs) {
    if (!String(doc.data().email ?? '').endsWith(DEMO_DOMAIN)) continue;
    for (const name of [
      COLLECTIONS.COACH_PLANS,
      COLLECTIONS.COACH_ENROLLMENTS,
      COLLECTIONS.COACH_PLAN_PAYMENTS,
    ]) {
      const snap = await collection(name).where('coachId', '==', doc.id).get();
      for (const d of snap.docs) await d.ref.delete();
    }
    await collection(COLLECTIONS.COACH_FINANCES).doc(doc.id).delete();
    await doc.ref.delete();
  }

  const now = new Date();
  for (const [i, demo] of DEMO_COACHES.entries()) {
    const { city, featured, featuredRank, ...profile } = demo;
    const cityId = await coachingCatalog.resolveCity(city, areasOfCoach(profile));
    const id = coachesRepository.newId();
    await coachesRepository.create(id, {
      ...profile,
      cityId,
      startingPrice: Math.min(...profile.prices.map((p) => p.pricePerMonth)),
      photoUrl: null,
      photoPath: null,
      status: COACH_STATUS.APPROVED,
      source: COACH_SOURCE.ADMIN,
      createdBy: null,
      // The first demo coach can log in via `npm run dev:token -- --as coach`.
      uid: i === 0 ? FAKE.COACH_UID : null,
      email: `demo.coach${i + 1}${DEMO_DOMAIN}`,
      phone: `+9190000000${i + 10}`,
      featured,
      featuredRank,
      // Weekly working hours (one-to-one plan classes): Mon-Sat mornings and evenings.
      availability: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat'].flatMap((day) => [
        { day, start: '06:00', end: '09:00' },
        { day, start: '17:00', end: '20:00' },
      ]),
      // Trial slots, so trials can be tried in DEV (paid for DEMO_TRIAL_PRICES, else free).
      trialSlots: demoTrialSlots(profile, DEMO_TRIAL_PRICES[profile.name] ?? 0, now),
      idType: 'pan',
      idLast4: '0000',
      idDocPath: null,
      idDocUploadedAt: null,
      idDocDeleteAfter: null,
      idDocDeletedAt: null,
      consentAt: null,
      verifiedBy: null,
      verifiedAt: now,
      approvedAt: now,
      rejectionReason: null,
      suspendedReason: null,
    });
    // Plans (chunk 3a) and the commission, so plans can be bought in DEV.
    await plansRepository.saveFinance(id, {
      commissionPerStudentMonth: DEMO_COMMISSION,
      commissionUpdatedBy: 'dev-seed',
      commissionUpdatedAt: now,
    });
    const plans = plansFor(profile);
    for (const plan of plans) {
      await plansRepository.createPlan(plansRepository.newPlanId(), {
        ...plan,
        coachId: id,
        createdBy: null,
      });
    }
    console.log(`demo coach ${demo.name} -> coaches/${id} (${plans.length} plan(s))`);
  }
  console.log(`Done (${projectId}). Try GET /api/coaches?city=Nagpur or ?city=Pune&area=Baner`);
}

main().then(
  () => process.exit(0),
  (err) => {
    console.error(err);
    process.exit(1);
  },
);
