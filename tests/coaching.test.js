import { describe, expect, it } from 'vitest';

import {
  cardView,
  initials,
  matchesFilters,
  publicView,
  rankCoaches,
  servesArea,
} from '#src/modules/coaching/coach-views.js';
import { cleanName, slugify, uniqueNames } from '#src/modules/coaching/coaching.model.js';
import {
  adminPatchBody,
  applicationBody,
  coachPatchBody,
  listQuery,
  profileSchema,
} from '#src/modules/coaching/coaching.schema.js';
import { detectFileType } from '#src/middlewares/upload.js';

/** A valid profile in request shape. */
const profile = (overrides = {}) => ({
  name: 'rohan kulkarni',
  gender: 'male',
  sportIds: ['cricket'],
  experienceYears: 8,
  bio: 'Former state player.',
  languages: ['hindi', 'English', 'HINDI'],
  ageGroups: ['kids', 'adults'],
  modes: ['venue', 'home'],
  city: ' nagpur ',
  area: 'dharampeth',
  venues: [{ type: 'turf', turfId: 't1' }],
  homeWholeCity: false,
  homeAreas: ['Dharampeth', 'civil lines'],
  prices: [
    { mode: 'venue', format: 'group', pricePerMonth: 2500 },
    { mode: 'home', format: 'one_to_one', pricePerMonth: 4000 },
  ],
  ...overrides,
});

const messages = (result) => result.error.issues.map((i) => i.message);

describe('names', () => {
  it('cleans typed names and compares them by slug', () => {
    expect(cleanName('  nagpur   city ')).toBe('Nagpur City');
    expect(cleanName('NAGPUR')).toBe('Nagpur');
    expect(cleanName('McDonald Nagar')).toBe('McDonald Nagar'); // mixed case kept as typed
    expect(slugify(' Nagpur City ')).toBe('nagpur-city');
    expect(slugify('Bengaluru (BLR)')).toBe('bengaluru-blr');
    expect(slugify('!!!')).toBe('');
    expect(uniqueNames(['hindi', 'Hindi', ' HINDI ', 'Marathi'])).toEqual(['Hindi', 'Marathi']);
  });

  it('builds initials for the avatar', () => {
    expect(initials('Rohan K.')).toBe('RK');
    expect(initials('Sneha')).toBe('S');
    expect(initials('  sneha  p  patil ')).toBe('SP');
    expect(initials('')).toBe('');
  });
});

describe('profile validation', () => {
  it('cleans a valid profile', () => {
    const p = profileSchema.parse(profile());
    expect(p).toMatchObject({
      name: 'Rohan Kulkarni',
      city: 'Nagpur',
      area: 'Dharampeth',
      languages: ['Hindi', 'English'],
      homeAreas: ['Dharampeth', 'Civil Lines'],
    });
  });

  it('checks venues and @Home areas against the teaching modes', () => {
    expect(messages(profileSchema.safeParse(profile({ venues: [] })))).toContain(
      'Add at least one venue',
    );
    expect(
      messages(
        profileSchema.safeParse(profile({ modes: ['home'], prices: [profile().prices[1]] })),
      ),
    ).toContain('Venues are only for venue coaching');
    expect(messages(profileSchema.safeParse(profile({ homeAreas: [] })))).toContain(
      'Add the areas covered for @Home coaching, or set homeWholeCity',
    );
    expect(profileSchema.safeParse(profile({ homeAreas: [], homeWholeCity: true })).success).toBe(
      true,
    );
    expect(
      messages(
        profileSchema.safeParse(
          profile({
            venues: [
              { type: 'turf', turfId: 't1' },
              { type: 'turf', turfId: 't1' },
            ],
          }),
        ),
      ),
    ).toContain('A turf is listed twice');
  });

  it('checks prices: each offered mode has one, no price for a mode not offered, no duplicates', () => {
    const venueOnly = { modes: ['venue'], homeAreas: [] };
    expect(
      messages(
        profileSchema.safeParse(
          profile({
            ...venueOnly,
            prices: [{ mode: 'home', format: 'group', pricePerMonth: 900 }],
          }),
        ),
      ),
    ).toEqual(
      expect.arrayContaining([
        'Price for home coaching, which is not offered',
        'Add a price for venue',
      ]),
    );
    const twice = { mode: 'venue', format: 'group', pricePerMonth: 2000 };
    expect(
      messages(profileSchema.safeParse(profile({ ...venueOnly, prices: [twice, twice] }))),
    ).toContain('Two prices for venue group');
    expect(
      messages(
        profileSchema.safeParse(
          profile({ prices: [{ mode: 'venue', format: 'group', pricePerMonth: 50 }] }),
        ),
      ),
    ).toContain('Price must be at least ₹100 per month');
  });

  it('parses an application sent as JSON in the "data" field', () => {
    const data = JSON.stringify({
      ...profile(),
      email: 'Coach@Example.COM',
      phone: '98765 43210',
      idType: 'pan',
      idLast4: '12ab',
      consent: true,
    });
    const parsed = applicationBody.parse({ data }).data;
    expect(parsed).toMatchObject({
      email: 'coach@example.com',
      phone: '+919876543210',
      idLast4: '12AB',
    });

    const without = (key, value) =>
      messages(
        applicationBody.safeParse({ data: JSON.stringify({ ...JSON.parse(data), [key]: value }) }),
      );
    expect(without('consent', false)).toContain(
      'Please agree to the ID verification terms to continue',
    );
    expect(without('idType', 'aadhaar')).toEqual([
      expect.stringContaining('ID type must be one of'),
    ]);
    expect(without('phone', '12345')).toContain('Enter a valid Indian mobile number');
    expect(messages(applicationBody.safeParse({ data: '{not json' }))).toContain(
      'The "data" field must be valid JSON',
    );
    expect(messages(applicationBody.safeParse({}))).toContain(
      'Send the profile as JSON in the "data" field',
    );
  });

  it('PATCH bodies never fill in defaults for fields that were not sent', () => {
    expect(coachPatchBody.parse({ bio: ' New bio ' })).toEqual({ bio: 'New bio' });
    expect(adminPatchBody.parse({ featured: true })).toEqual({ featured: true });
    expect(coachPatchBody.safeParse({}).success).toBe(false);
    expect(coachPatchBody.safeParse({ featured: true }).success).toBe(false); // admin only
    expect(coachPatchBody.safeParse({ email: 'x@example.com' }).success).toBe(false);
  });

  it('list query: blank values are ignored, limit and cursor are bounded', () => {
    expect(listQuery.parse({ city: '', mode: '', limit: '5' })).toEqual({
      limit: 5,
      cursor: 0,
    });
    expect(listQuery.safeParse({ limit: '500' }).success).toBe(false);
    expect(listQuery.safeParse({ ageGroup: 'seniors' }).success).toBe(false);
  });
});

describe('views and ranking', () => {
  const sports = new Map([
    ['cricket', { id: 'cricket', name: 'Cricket', active: true }],
    ['football', { id: 'football', name: 'Football', active: true }],
    ['polo', { id: 'polo', name: 'Polo', active: false }],
  ]);
  const turf = { id: 't1', active: true, raw: { name: 'Alpha Arena', address: 'Ring Road' } };
  const ctx = {
    sports,
    cities: new Map([['nagpur', { id: 'nagpur', name: 'Nagpur' }]]),
    turfs: new Map([['t1', turf]]),
  };
  const coach = (overrides = {}) => ({
    id: 'c1',
    name: 'Rohan K.',
    gender: 'male',
    sportIds: ['cricket'],
    experienceYears: 8,
    bio: '',
    languages: ['Hindi'],
    ageGroups: ['kids', 'adults'],
    modes: ['venue', 'home'],
    cityId: 'nagpur',
    area: 'Dharampeth',
    venues: [
      { type: 'turf', turfId: 't1' },
      { type: 'turf', turfId: 'gone' },
      { type: 'other', name: 'City Ground', address: null, area: 'Sadar' },
    ],
    homeWholeCity: false,
    homeAreas: ['Civil Lines'],
    prices: [
      { mode: 'home', format: 'one_to_one', pricePerMonth: 4000 },
      { mode: 'venue', format: 'group', pricePerMonth: 2500 },
    ],
    startingPrice: 2500,
    availability: [],
    trialSlots: [],
    featured: false,
    featuredRank: null,
    email: 'private@example.com',
    phone: '+919876543210',
    ...overrides,
  });

  it('cards and profiles show public fields only', () => {
    const card = cardView(coach(), ctx);
    expect(card).toMatchObject({
      initials: 'RK',
      sports: [{ id: 'cricket', name: 'Cricket' }],
      city: { id: 'nagpur', name: 'Nagpur' },
      // No trial slots yet: trials can't be booked.
      trial: { available: false, priceFrom: null, priceLabel: null },
    });
    expect(card).not.toHaveProperty('startingPrice');
    // The card shows the lowest trial price of the slots still offered.
    const slot = (id, price, extra = {}) => ({
      id,
      active: true,
      days: ['sat'],
      start: '07:00',
      durationMinutes: 60,
      mode: 'venue',
      venueKey: 'turf:t1',
      sportId: 'cricket',
      capacity: 5,
      price,
      ageGroups: ['kids'],
      skillLevels: [],
      validFrom: null,
      validUntil: null,
      note: null,
      cancelledDates: [],
      ...extra,
    });
    expect(cardView(coach({ trialSlots: [slot('a', 1500), slot('b', 199)] }), ctx).trial).toEqual({
      available: true,
      priceFrom: 199,
      priceLabel: 'From ₹199',
    });
    expect(cardView(coach({ trialSlots: [slot('a', 1500)] }), ctx).trial).toMatchObject({
      priceLabel: '₹1,500',
    });
    expect(
      cardView(coach({ trialSlots: [slot('a', 1500), slot('b', 0)] }), ctx).trial.priceLabel,
    ).toBe('Free');
    // Retired slots and slots whose dates are over are not offered.
    expect(
      cardView(
        coach({
          trialSlots: [slot('a', 0, { active: false }), slot('b', 0, { validUntil: '2020-01-01' })],
        }),
        ctx,
      ).trial.available,
    ).toBe(false);
    const profileView = publicView(coach(), ctx);
    expect(profileView.venues).toEqual([
      {
        key: 'turf:t1',
        type: 'turf',
        turfId: 't1',
        name: 'Alpha Arena',
        address: 'Ring Road',
        area: null,
      },
      // the inactive turf is hidden
      {
        key: 'other:city-ground',
        type: 'other',
        name: 'City Ground',
        address: null,
        area: 'Sadar',
      },
    ]);
    expect(profileView.prices.map((p) => p.pricePerMonth)).toEqual([2500, 4000]);
    expect(profileView.trial).toEqual({ available: false, priceFrom: null, priceLabel: null });
    expect(JSON.stringify(profileView)).not.toMatch(/private@example\.com|9876543210/);
  });

  it('knows which areas a coach serves', () => {
    expect(servesArea(coach(), 'dharampeth', ctx)).toBe(true); // base area
    expect(servesArea(coach(), 'Civil Lines', ctx)).toBe(true); // @Home area
    expect(servesArea(coach(), 'sadar', ctx)).toBe(true); // venue area
    expect(servesArea(coach(), 'Manish Nagar', ctx)).toBe(false);
    expect(servesArea(coach({ homeWholeCity: true }), 'Manish Nagar', ctx)).toBe(true);
  });

  it('filters by sport, mode, age group, gender and search words', () => {
    const c = coach();
    expect(matchesFilters(c, { sport: 'cricket', mode: 'home', ageGroup: 'kids' }, ctx)).toBe(true);
    expect(matchesFilters(c, { sport: 'football' }, ctx)).toBe(false);
    expect(matchesFilters(c, { ageGroup: 'teens' }, ctx)).toBe(false);
    expect(matchesFilters(c, { gender: 'female' }, ctx)).toBe(false);
    expect(matchesFilters(c, { q: 'rohan cricket' }, ctx)).toBe(true);
    expect(matchesFilters(c, { q: 'alpha arena' }, ctx)).toBe(true);
    expect(matchesFilters(c, { q: 'football' }, ctx)).toBe(false);
    // Only deactivated sports left: hidden from the listing.
    expect(matchesFilters(coach({ sportIds: ['polo'] }), {}, ctx)).toBe(false);
  });

  it('ranks featured first, then the user area, then experience, then name', () => {
    const list = [
      coach({
        id: 'far-veteran',
        area: 'Wardha Road',
        homeAreas: [],
        venues: [],
        modes: ['home'],
        experienceYears: 20,
      }),
      coach({ id: 'near-junior', experienceYears: 2 }),
      coach({ id: 'near-senior', experienceYears: 10 }),
      coach({ id: 'featured-2', featured: true, featuredRank: 2, area: 'X', homeAreas: [] }),
      coach({ id: 'featured-1', featured: true, featuredRank: 1, area: 'X', homeAreas: [] }),
      coach({ id: 'featured-no-rank', featured: true, area: 'X', homeAreas: [] }),
    ];
    const order = (area) => rankCoaches(list, { area }, ctx).map((c) => c.id);
    expect(order('Dharampeth')).toEqual([
      'featured-1',
      'featured-2',
      'featured-no-rank',
      'near-senior',
      'near-junior',
      'far-veteran',
    ]);
    // Without an area: featured, then experience.
    expect(order(undefined).slice(3)).toEqual(['far-veteran', 'near-senior', 'near-junior']);
  });
});

describe('file type detection', () => {
  it('trusts the content, not the file name or browser type', () => {
    const pad = (head) => Buffer.concat([head, Buffer.alloc(16)]);
    expect(detectFileType(pad(Buffer.from([0xff, 0xd8, 0xff, 0xe0])))).toBe('image/jpeg');
    expect(detectFileType(pad(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])))).toBe(
      'image/png',
    );
    expect(detectFileType(pad(Buffer.from('RIFF\0\0\0\0WEBP')))).toBe('image/webp');
    expect(detectFileType(pad(Buffer.from('%PDF-1.7')))).toBe('application/pdf');
    expect(detectFileType(pad(Buffer.from('<html><script>')))).toBeNull();
    expect(detectFileType(Buffer.from('tiny'))).toBeNull();
  });
});
