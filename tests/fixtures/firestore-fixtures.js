/**
 * Fake Firestore documents shaped like production data (see docs/db-schema.md).
 *
 * Production data has several legacy shapes for the same thing; each builder has variants so
 * repositories are tested against all of them. All names, phones and emails are fake.
 */
import { GeoPoint, Timestamp } from 'firebase-admin/firestore';

import { COLLECTIONS, SUBCOLLECTIONS, collection } from '#src/infrastructure/collections.js';

const ts = (iso) => Timestamp.fromDate(new Date(iso));

export const FAKE = Object.freeze({
  USER_UID: 'testUserUid0000000000001',
  LEGACY_USER_UID: 'testUserUid0000000000002',
  OWNER_UID: 'testOwnerUid000000000001',
  LEGACY_OWNER_UID: 'testOwnerUid000000000002',
  ADMIN_UID: 'testAdminUid000000000001',
  // Login of the first demo coach from `npm run dev:seed-coaching` (for `dev:token --as coach`).
  COACH_UID: 'testCoachUid000000000001',
  TURF_ID: 'testTurfId00000000000001',
  LEGACY_TURF_ID: 'testTurfId00000000000002',
  TOURNAMENT_ID: 'testTournamentId00000001',
  SPLIT_GROUP_ID: 'testSplitGroupId00000001',
  COUPON_CODE: 'TESTFLAT100', // coupon ids are the upper-case code
  PHONE: '+910000000001',
  PHONE_2: '+910000000002',
});

// ---------------------------------------------------------------------------------------------
// Turfs and the bookings embedded in Turfs.timeSlots
// ---------------------------------------------------------------------------------------------

/** Online booking paid through Razorpay (current shape written by booking-service). */
export function onlineBooking(overrides = {}) {
  return {
    turfId: FAKE.TURF_ID,
    daySlot: 'Friday',
    monthSlot: '23 May',
    timeSlot: '9 AM - 10 AM',
    userUid: FAKE.USER_UID,
    status: 'confirmed',
    paid: 'Not Paid to Owner',
    price: 800,
    commission: 40,
    payout: 760,
    transactionId: 'pay_TEST0000000001',
    bookingDate: ts('2026-05-20T10:00:00Z'),
    ...overrides,
  };
}

/** Older booking: capitalised status, `commision` typo, ISO-string date, numeric daySlot. */
export function legacyBooking(overrides = {}) {
  return {
    turfId: FAKE.TURF_ID,
    daySlot: '24',
    monthSlot: '24 May',
    timeSlot: '10 AM - 11 AM',
    userUid: FAKE.LEGACY_USER_UID,
    status: 'Confirmed',
    paid: 'Paid to Owner',
    price: 1100,
    commision: 55,
    platformFees: 12.5,
    payout: 1045,
    transactionId: 'pay_TEST0000000002',
    bookingDate: '2025-08-21T09:30:00.000Z',
    ...overrides,
  };
}

/** Walk-in booking entered by admin/owner: no real user uid, contact in userDetails. */
export function offlineBooking(overrides = {}) {
  return {
    turfId: FAKE.TURF_ID,
    daySlot: 'Saturday',
    monthSlot: '24 May',
    timeSlot: '6 PM - 7 PM',
    userUid: 'offline',
    status: 'booked_offline',
    source: 'admin',
    bookedBy: FAKE.ADMIN_UID,
    paid: 'Collected by Owner',
    paymentMethod: 'cash',
    paymentStatus: 'paid',
    price: 900,
    commission: 0,
    payout: 900,
    notes: '',
    userDetails: { name: 'Walk-in Test Player', phone: FAKE.PHONE_2, email: '' },
    bookingDate: ts('2026-05-24T12:00:00Z'),
    ...overrides,
  };
}

/** Slot blocked by the owner through the WhatsApp bot. */
export function whatsappBlockedSlot(overrides = {}) {
  return {
    turfId: FAKE.TURF_ID,
    daySlot: 'Sunday',
    monthSlot: '25 May',
    timeSlot: '7 AM - 8 AM',
    status: 'blocked',
    blockedBy: 'owner',
    blockedVia: 'whatsapp',
    source: 'whatsapp_owner',
    bookingDate: ts('2026-05-24T18:00:00Z'),
    ...overrides,
  };
}

/** Cancelled booking with a partial refund. */
export function cancelledBooking(overrides = {}) {
  return {
    ...onlineBooking({ timeSlot: '8 PM - 9 PM', transactionId: 'pay_TEST0000000003' }),
    status: 'cancelled',
    cancelledAt: ts('2026-05-22T08:00:00Z'),
    originalAmount: 1100,
    deductedAmount: 110,
    refundAmount: 990,
    refundStatus: '90% refund (10% deduction)',
    ...overrides,
  };
}

/** Booking paid through a split-payment group. */
export function splitBooking(overrides = {}) {
  return {
    ...onlineBooking({ timeSlot: '5 PM - 6 PM', transactionId: 'pay_TEST0000000004' }),
    splitGroupId: FAKE.SPLIT_GROUP_ID,
    ...overrides,
  };
}

export function buildTurf(overrides = {}) {
  return {
    name: 'Test Turf Alpha',
    address: '1 Test Road, Nagpur',
    city: 'Nagpur',
    price: 800,
    rating: 4.2,
    imageurl: 'https://example.com/test-turf.jpg',
    active: true,
    isTopTurf: true,
    availability: 'Active',
    ownerId: FAKE.OWNER_UID,
    sport: ['Cricket', 'Football'],
    formats: ['5v5', '7v7'],
    amenities: ['Parking', 'Washroom', 'Drinking Water'],
    coordinates: '',
    location: new GeoPoint(21.1458, 79.0882),
    createdAt: ts('2026-06-01T00:00:00Z'),
    updatedAt: ts('2026-11-01T00:00:00Z'),
    timeSlots: [
      onlineBooking(),
      legacyBooking(),
      offlineBooking(),
      whatsappBlockedSlot(),
      cancelledBooking(),
      splitBooking(),
    ],
    ...overrides,
  };
}

/** Old turf document: price as string, no owner/city/active/sport fields, no bookings. */
export function buildLegacyTurf(overrides = {}) {
  return {
    name: 'Test Turf Legacy',
    address: '2 Old Street, Nagpur',
    price: '600',
    rating: 3.5,
    imageurl: 'https://example.com/test-turf-legacy.jpg',
    ...overrides,
  };
}

// ---------------------------------------------------------------------------------------------
// Users, owners, admins
// ---------------------------------------------------------------------------------------------

export function buildUser(overrides = {}) {
  return {
    uid: FAKE.USER_UID,
    name: 'Test User',
    email: 'test.user@example.com',
    emailVerified: true,
    role: 'user',
    mobile: FAKE.PHONE,
    gender: 'Male',
    dob: '01/01/2000',
    area: 'Test Area',
    city: 'Nagpur',
    state: 'Maharashtra',
    pincode: '440001',
    referralCode: 'TESTCODE1',
    createdAt: ts('2026-01-10T00:00:00Z'),
    ...overrides,
  };
}

/** Old user document: no uid/role, phone in `phoneNumber`, `fullname`, null profile fields. */
export function buildLegacyUser(overrides = {}) {
  return {
    name: 'Legacy Test User',
    fullname: 'Legacy Test User',
    email: 'legacy.user@example.com',
    phoneNumber: FAKE.PHONE_2,
    mobile: null,
    gender: null,
    dob: null,
    city: null,
    state: null,
    pincode: null,
    referralCode: '',
    fcmTokens: ['fake-fcm-token-1', 'fake-fcm-token-2'],
    ...overrides,
  };
}

export function buildOwner(overrides = {}) {
  return {
    uid: FAKE.OWNER_UID,
    name: 'Test Owner',
    email: 'test.owner@example.com',
    emailVerified: true,
    role: 'owner',
    phone: FAKE.PHONE,
    createdAt: ts('2025-08-15T00:00:00Z'),
    ...overrides,
  };
}

/** Old owner document: turf linked via `turfID` and `turfs[]`, phone in `phoneNumber`. */
export function buildLegacyOwner(overrides = {}) {
  return {
    uid: FAKE.LEGACY_OWNER_UID,
    name: 'Legacy Test Owner',
    email: 'legacy.owner@example.com',
    phoneNumber: FAKE.PHONE_2,
    turfID: FAKE.LEGACY_TURF_ID,
    turfs: [FAKE.LEGACY_TURF_ID],
    gender: 'male',
    ...overrides,
  };
}

export function buildAdmin(overrides = {}) {
  return {
    uid: FAKE.ADMIN_UID,
    name: 'Test Admin',
    email: 'test.admin@example.com',
    phone: '',
    createdAt: 1755821217138, // epoch millis in prod for older admins
    grantedAt: ts('2026-11-01T00:00:00Z'),
    ...overrides,
  };
}

// ---------------------------------------------------------------------------------------------
// Payments, split groups, loyalty, referrals
// ---------------------------------------------------------------------------------------------

export function buildPendingOrder(overrides = {}) {
  return {
    turfId: FAKE.TURF_ID,
    userUid: FAKE.USER_UID,
    daySlot: 'Friday',
    monthSlot: '30 May',
    timeSlots: ['9 AM - 10 AM', '10 AM - 11 AM'],
    amount: 1600,
    paid: 'Not Paid to Owner',
    status: 'pending',
    splitCount: 1,
    userDetails: { name: 'Test User', email: 'test.user@example.com', phone: FAKE.PHONE },
    createdAt: '2026-05-25T10:00:00.000Z',
    ...overrides,
  };
}

/** Older pending order: `slots` instead of `timeSlots`, Timestamp dates, expectedAmount. */
export function buildLegacyPendingOrder(overrides = {}) {
  return {
    turfId: FAKE.TURF_ID,
    turfName: 'Test Turf Alpha',
    userUid: FAKE.USER_UID,
    daySlot: 'Monday',
    monthSlot: 'Apr',
    slots: ['6 PM - 7 PM'],
    expectedAmount: 1116.5,
    status: 'pending',
    bookingDate: ts('2026-04-06T00:00:00Z'),
    createdAt: ts('2026-04-05T10:00:00Z'),
    ...overrides,
  };
}

export function buildSplitGroup(overrides = {}) {
  return {
    turfId: FAKE.TURF_ID,
    turfName: 'Test Turf Alpha',
    timeSlots: ['5 PM - 6 PM'],
    daySlot: 'Sunday',
    monthSlot: '25 May',
    totalAmount: 1600,
    perPersonAmount: 800,
    splitCount: 2,
    collectedAmount: 0,
    organizerUid: FAKE.USER_UID,
    organizerName: 'Test User',
    organizerPhone: FAKE.PHONE,
    members: [
      {
        uid: FAKE.USER_UID,
        name: 'Test User',
        phone: FAKE.PHONE,
        email: 'test.user@example.com',
        amount: 800,
        status: 'pending',
      },
      { name: 'Test Friend', phone: '', amount: 800, status: 'pending' },
    ],
    status: 'pending',
    createdAt: '2026-05-24T10:00:00.000Z',
    expiresAt: '2026-05-24T10:30:00.000Z',
    ...overrides,
  };
}

export function buildLoyaltyPoints(overrides = {}) {
  return { balance: 125, ...overrides };
}

export function buildLoyaltyHistory(overrides = {}) {
  return {
    userId: FAKE.USER_UID,
    amount: 25,
    type: 'credit',
    reason: 'Welcome bonus',
    timestamp: ts('2026-01-10T00:00:00Z'),
    ...overrides,
  };
}

/** Coupon `Coupons/TESTFLAT100`: ₹100 off, reusable (perUserLimit 0) so tests can repeat it. */
export function buildCoupon(overrides = {}) {
  return {
    code: FAKE.COUPON_CODE,
    description: 'Test: ₹100 off',
    type: 'flat',
    value: 100,
    active: true,
    perUserLimit: 0,
    usedCount: 0,
    holds: {},
    ...overrides,
  };
}

export function buildReferral(overrides = {}) {
  return {
    referrerId: FAKE.USER_UID,
    refereeId: FAKE.LEGACY_USER_UID,
    code: 'TESTCODE1',
    status: 'completed',
    timestamp: ts('2025-08-20T00:00:00Z'),
    ...overrides,
  };
}

// ---------------------------------------------------------------------------------------------
// Tournaments
// ---------------------------------------------------------------------------------------------

export function buildTournament(overrides = {}) {
  return {
    name: 'Test Cricket Cup',
    description: 'Fake tournament for tests',
    image: 'https://example.com/test-tournament.jpg',
    sport: 'cricket',
    venue: 'Test Turf Alpha',
    rules: 'Standard rules',
    teamSize: 7,
    maxTeams: 8,
    registeredTeams: 1,
    registrationFee: 2100,
    prizePool: 10000,
    status: 'completed',
    startDate: ts('2026-01-15T00:00:00Z'),
    endDate: ts('2026-01-16T00:00:00Z'),
    createdAt: ts('2026-01-01T00:00:00Z'),
    ...overrides,
  };
}

/** Team in Tournaments/{id}/teams. One player uses the legacy capitalised `Phone` key. */
export function buildTeam(overrides = {}) {
  return {
    tournamentId: FAKE.TOURNAMENT_ID,
    teamName: 'Test Strikers',
    captainName: 'Test Captain',
    captainPhone: FAKE.PHONE,
    amount: 2100,
    players: [
      { name: 'Test Player 1', phone: FAKE.PHONE },
      { name: 'Test Player 2', phone: '' },
      { name: 'Test Player 3', Phone: '' },
    ],
    createdAt: '2026-01-05T10:00:00.000Z',
    registeredAt: ts('2026-01-05T10:00:00Z'),
    ...overrides,
  };
}

/**
 * Registration made by the logged-in test user (GET /tournaments/my-registrations), unpaid.
 * registrationId = the document id = the Razorpay order id.
 */
export function buildOwnedRegistration(overrides = {}) {
  return {
    tournamentId: FAKE.TOURNAMENT_ID,
    userUid: FAKE.USER_UID,
    teamName: 'Test My Team',
    captainName: 'Test Captain 3',
    captainPhone: FAKE.PHONE,
    amount: 2100,
    players: [{ name: 'Test Player C', phone: '' }],
    orderId: 'order_TEST0000000004',
    status: 'pending',
    createdAt: '2026-01-07T10:00:00.000Z',
    ...overrides,
  };
}

/** Pending registration: `players[]` mixes plain strings and objects, as in prod. */
export function buildPendingRegistration(overrides = {}) {
  return {
    tournamentId: FAKE.TOURNAMENT_ID,
    teamName: 'Test Pending Team',
    captainName: 'Test Captain 2',
    captainPhone: FAKE.PHONE_2,
    amount: 2100,
    players: ['Test Player A', { name: 'Test Player B', phone: FAKE.PHONE_2 }],
    createdAt: '2026-01-06T10:00:00.000Z',
    ...overrides,
  };
}

// ---------------------------------------------------------------------------------------------
// Seeding
// ---------------------------------------------------------------------------------------------

/**
 * Every fake document ID starts with one of these, so fake data can always be told apart from
 * real DEV data, and cleanup can never delete a document it did not create. (`TEST`: coupon
 * ids are upper-case codes.)
 */
export const FAKE_ID_PATTERN = /^(test|TEST|order_TEST)/;

/** All fake documents as `{ ref, data }`, using the real (production) collection names. */
export function datasetDocs() {
  const topLevel = [
    [COLLECTIONS.TURFS, FAKE.TURF_ID, buildTurf()],
    [COLLECTIONS.TURFS, FAKE.LEGACY_TURF_ID, buildLegacyTurf()],
    [COLLECTIONS.USERS, FAKE.USER_UID, buildUser()],
    [COLLECTIONS.USERS, FAKE.LEGACY_USER_UID, buildLegacyUser()],
    [COLLECTIONS.OWNERS, FAKE.OWNER_UID, buildOwner()],
    [COLLECTIONS.OWNERS, FAKE.LEGACY_OWNER_UID, buildLegacyOwner()],
    [COLLECTIONS.ADMINS, FAKE.ADMIN_UID, buildAdmin()],
    [COLLECTIONS.PENDING_ORDERS, 'order_TEST0000000001', buildPendingOrder()],
    [COLLECTIONS.PENDING_ORDERS, 'order_TEST0000000002', buildLegacyPendingOrder()],
    [COLLECTIONS.SPLIT_GROUPS, FAKE.SPLIT_GROUP_ID, buildSplitGroup()],
    [COLLECTIONS.LOYALTY_POINTS, FAKE.USER_UID, buildLoyaltyPoints()],
    [COLLECTIONS.LOYALTY_HISTORY, 'testLoyaltyHistory000001', buildLoyaltyHistory()],
    [COLLECTIONS.COUPONS, FAKE.COUPON_CODE, buildCoupon()],
    [COLLECTIONS.REFERRALS, 'testReferral000000000001', buildReferral()],
    [COLLECTIONS.TOURNAMENTS, FAKE.TOURNAMENT_ID, buildTournament()],
    [COLLECTIONS.PENDING_REGISTRATIONS, 'order_TEST0000000003', buildPendingRegistration()],
    [COLLECTIONS.PENDING_REGISTRATIONS, 'order_TEST0000000004', buildOwnedRegistration()],
  ];

  const docs = topLevel.map(([name, id, data]) => ({ ref: collection(name).doc(id), data }));
  docs.push({
    ref: collection(COLLECTIONS.TOURNAMENTS)
      .doc(FAKE.TOURNAMENT_ID)
      .collection(SUBCOLLECTIONS.TOURNAMENT_TEAMS)
      .doc('testTeam0000000000000001'),
    data: buildTeam(),
  });

  const unsafe = docs.filter(({ ref }) => !FAKE_ID_PATTERN.test(ref.id));
  if (unsafe.length) {
    throw new Error(`Fake doc ids must match ${FAKE_ID_PATTERN}: ${unsafe.map((d) => d.ref.path)}`);
  }
  return docs;
}

/**
 * Writes (or resets) the fake dataset. Uses fixed IDs, so running it again overwrites the same
 * documents instead of creating duplicates. Only call it after the DEV project safety check.
 */
export async function seedDataset() {
  const docs = datasetDocs();
  await Promise.all(docs.map(({ ref, data }) => ref.set(data)));
  return docs.map(({ ref }) => ref.path);
}

/** Deletes exactly the fake documents created by seedDataset(), nothing else. */
export async function cleanDataset() {
  const docs = datasetDocs().reverse(); // subcollection docs first
  for (const { ref } of docs) await ref.delete();
  return docs.map(({ ref }) => ref.path);
}
