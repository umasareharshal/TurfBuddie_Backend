/**
 * Coaching chunk 1: sports, cities, self-signup applications, admin moderation, the public
 * listing and the coach's own profile, against the DEV project (Firestore + Storage).
 *
 * Firebase Auth is faked. Everything created here uses test names (sports "test-coaching-*",
 * city "testcoach-*", emails "@coaching.example.test") and is deleted before and after.
 */
import { deflateSync } from 'node:zlib';

import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => {
  const accounts = new Map();
  let counter = 0;
  const authError = (code) => Object.assign(new Error(code), { code });
  const fakeAuth = {
    async verifyIdToken(token) {
      const match = /^test:(admin|coach|user):(.+)$/.exec(token);
      if (!match) throw authError('auth/argument-error');
      const [, role, uid] = match;
      return { uid, ...(role === 'admin' && { admin: true }), ...(role === 'coach' && { role }) };
    },
    async getUser(uid) {
      if (!accounts.has(uid)) throw authError('auth/user-not-found');
      return { ...accounts.get(uid) };
    },
    async getUserByEmail(email) {
      const found = [...accounts.values()].find((a) => a.email === email);
      if (!found) throw authError('auth/user-not-found');
      return { ...found };
    },
    async createUser({ email, displayName, emailVerified }) {
      if ([...accounts.values()].some((a) => a.email === email)) {
        throw authError('auth/email-already-exists');
      }
      counter += 1;
      const uid = `testAuthCoach${String(counter).padStart(8, '0')}`;
      accounts.set(uid, { uid, email, displayName, emailVerified });
      return { ...accounts.get(uid) };
    },
    async setCustomUserClaims(uid, claims) {
      accounts.get(uid).customClaims = claims;
    },
    async generatePasswordResetLink(email) {
      if (![...accounts.values()].some((a) => a.email === email)) {
        throw authError('auth/user-not-found');
      }
      return `https://example.test/set-password?email=${encodeURIComponent(email)}`;
    },
    async deleteUser(uid) {
      accounts.delete(uid);
    },
    async revokeRefreshTokens(uid) {
      accounts.get(uid).revoked = true;
    },
  };
  return { accounts, fakeAuth };
});

vi.mock('#src/infrastructure/firebase.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getAdminAuth: () => state.fakeAuth,
}));

const { createApp } = await import('#src/app.js');
const { COLLECTIONS, collection } = await import('#src/infrastructure/collections.js');
const { deleteFile, fileExists } = await import('#src/infrastructure/storage.js');
const { coachesService } = await import('#src/modules/coaching/coaches.service.js');
const { FAKE, seedDataset } = await import('../fixtures/firestore-fixtures.js');

const app = createApp();
const bearer = (role, uid) => ({ Authorization: `Bearer test:${role}:${uid}` });
const ADMIN = bearer('admin', FAKE.ADMIN_UID);
const USER = bearer('user', FAKE.USER_UID);
const EMAIL_DOMAIN = '@coaching.example.test';
const CITY = 'Testcoach City';
const CITY_ID = 'testcoach-city';
const CRICKET = 'test-coaching-cricket';
const FOOTBALL = 'test-coaching-football';

/** A real (blank, grey) PNG of the given size. */
function png(width, height) {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (buf) => {
    let c = 0xffffffff;
    for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type), data]);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc(body));
    return Buffer.concat([len, body, sum]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 0;
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(width, 200)]);
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const PHOTO = png(300, 300);
const PDF = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\ntrailer << >>\n%%EOF\n');

let emailCounter = 0;
const email = (name) => `${name}.${Date.now()}.${(emailCounter += 1)}${EMAIL_DOMAIN}`;

const profile = (overrides = {}) => ({
  name: 'test coach rohan',
  gender: 'male',
  sportIds: [CRICKET],
  experienceYears: 8,
  bio: 'Former state-level player.',
  languages: ['Hindi', 'english'],
  ageGroups: ['kids', 'adults'],
  modes: ['venue', 'home'],
  city: CITY,
  area: 'Dharampeth',
  venues: [
    { type: 'turf', turfId: FAKE.TURF_ID },
    { type: 'other', name: 'Test City Ground', address: 'Near Lake', area: 'Sadar' },
  ],
  homeAreas: ['Civil Lines'],
  prices: [
    { mode: 'venue', format: 'group', pricePerMonth: 2500 },
    { mode: 'home', format: 'one_to_one', pricePerMonth: 4000 },
  ],
  ...overrides,
});

const application = (overrides = {}) => ({
  ...profile(),
  email: email('applicant'),
  phone: '9876543210',
  idType: 'pan',
  idLast4: '12ab',
  consent: true,
  ...overrides,
});

/** Multipart POST with the profile as JSON in "data". */
function multipart(path, data, files = {}, headers = {}) {
  const req = request(app).post(path).set(headers);
  if (data !== undefined) req.field('data', typeof data === 'string' ? data : JSON.stringify(data));
  if (files.photo)
    req.attach('photo', files.photo, { filename: 'me.png', contentType: 'image/png' });
  if (files.idDocument) {
    req.attach('idDocument', files.idDocument.buffer, {
      filename: files.idDocument.filename ?? 'id.pdf',
      contentType: files.idDocument.contentType ?? 'application/pdf',
    });
  }
  return req;
}

const apply = (data, files = { photo: PHOTO, idDocument: { buffer: PDF } }) =>
  multipart('/api/coaching/applications', data, files);

const coachDoc = async (id) => (await collection(COLLECTIONS.COACHES).doc(id).get()).data();

async function cleanUp() {
  const coaches = await collection(COLLECTIONS.COACHES).get();
  const mine = coaches.docs.filter((d) => String(d.data().email ?? '').endsWith(EMAIL_DOMAIN));
  for (const doc of mine) {
    const { photoPath, idDocPath } = doc.data();
    if (photoPath) await deleteFile(photoPath);
    if (idDocPath) await deleteFile(idDocPath);
    const logs = await collection(COLLECTIONS.COACH_ID_DOC_ACCESS_LOGS)
      .where('coachId', '==', doc.id)
      .get();
    for (const log of logs.docs) await log.ref.delete();
    await doc.ref.delete();
  }
  for (const name of [COLLECTIONS.COACHING_CITIES, COLLECTIONS.COACHING_SPORTS]) {
    const snap = await collection(name).get();
    for (const doc of snap.docs) {
      if (doc.id.startsWith('testcoach-') || doc.id.startsWith('test-coaching-')) {
        await doc.ref.delete();
      }
    }
  }
}

beforeAll(async () => {
  await seedDataset();
  await cleanUp();
}, 120_000);

afterAll(async () => {
  await cleanUp();
  await seedDataset();
}, 120_000);

const ids = {};

describe('sports (admin configures, apps list active ones)', () => {
  it('is admin only', async () => {
    const res = await request(app)
      .post('/api/admin/coaching/sports')
      .set(USER)
      .send({ name: 'Test Coaching Cricket' });
    expect(res.status).toBe(403);
  });

  it('creates sports with an id from the name and refuses duplicates', async () => {
    const cricket = await request(app)
      .post('/api/admin/coaching/sports')
      .set(ADMIN)
      .send({ name: 'test coaching cricket', order: 1 });
    expect(cricket.status).toBe(201);
    expect(cricket.body.data.sport).toEqual({
      id: CRICKET,
      name: 'Test Coaching Cricket',
      active: true,
      order: 1,
    });

    const dup = await request(app)
      .post('/api/admin/coaching/sports')
      .set(ADMIN)
      .send({ name: 'TEST COACHING CRICKET' });
    expect(dup.status).toBe(409);

    const football = await request(app)
      .post('/api/admin/coaching/sports')
      .set(ADMIN)
      .send({ name: 'Test Coaching Football', order: 2 });
    expect(football.status).toBe(201);
  });

  it('lists active sports publicly; deactivated ones disappear', async () => {
    const off = await request(app)
      .patch(`/api/admin/coaching/sports/${FOOTBALL}`)
      .set(ADMIN)
      .send({ active: false });
    expect(off.body.data.sport.active).toBe(false);

    const res = await request(app).get('/api/coaching/sports');
    expect(res.status).toBe(200);
    const mine = res.body.data.sports.filter((s) => s.id.startsWith('test-coaching-'));
    expect(mine).toEqual([{ id: CRICKET, name: 'Test Coaching Cricket' }]);

    await request(app)
      .patch(`/api/admin/coaching/sports/${FOOTBALL}`)
      .set(ADMIN)
      .send({ active: true });
  });
});

describe('self-signup application', () => {
  it('needs the photo, the ID file, consent and a consistent profile', async () => {
    const error = async (res) => (await res).body.error;

    expect((await error(apply(application(), { idDocument: { buffer: PDF } }))).message).toBe(
      'A profile photo is required (file field "photo").',
    );
    expect((await error(apply(application(), { photo: PHOTO }))).message).toBe(
      'An ID document is required (file field "idDocument").',
    );
    expect((await error(apply(application({ consent: false })))).message).toBe(
      'Please agree to the ID verification terms to continue',
    );
    expect((await error(apply(application({ homeAreas: [] })))).message).toBe(
      'Add the areas covered for @Home coaching, or set homeWholeCity',
    );
    expect((await error(apply(application({ sportIds: ['test-coaching-nope'] })))).message).toBe(
      'Unknown or inactive sport: test-coaching-nope',
    );
    expect((await error(apply('{broken'))).message).toBe('The "data" field must be valid JSON');
    // The content decides the type: an HTML file sent as "application/pdf" is refused.
    const fake = await error(
      apply(application(), {
        photo: PHOTO,
        idDocument: { buffer: Buffer.from('<html><script>alert(1)</script></html>') },
      }),
    );
    expect(fake.message).toBe('ID document must be one of: JPEG, PNG, WEBP, PDF.');
    const tiny = await error(
      apply(application(), { photo: png(100, 100), idDocument: { buffer: PDF } }),
    );
    expect(tiny.message).toContain('Photo must be at least 200 x 200 px');
  });

  it('creates a pending application with a private ID file', async () => {
    const data = application({ email: email('rohan') });
    const res = await apply(data);
    expect(res.status).toBe(201);
    expect(res.body.data).toEqual({ applicationId: expect.any(String), status: 'pending' });
    ids.rohan = res.body.data.applicationId;

    const stored = await coachDoc(ids.rohan);
    expect(stored).toMatchObject({
      status: 'pending',
      source: 'self',
      uid: null,
      name: 'Test Coach Rohan',
      cityId: CITY_ID,
      phone: '+919876543210',
      idType: 'pan',
      idLast4: '12AB',
      startingPrice: 2500,
      languages: ['Hindi', 'English'],
    });
    expect(stored.idDocPath).toMatch(new RegExp(`^private/coach-id-docs/${ids.rohan}/`));
    expect(stored.idDocDeleteAfter).toBeNull();
    expect(stored.consentAt).toBeTruthy();
    expect(await fileExists(stored.idDocPath)).toBe(true);
    ids.rohanEmail = data.email;

    // Same email again while the first application is open: refused.
    const again = await apply(application({ email: data.email }));
    expect(again.status).toBe(409);
  });

  it('keeps pending coaches out of the public listing and city picker', async () => {
    const list = await request(app).get('/api/coaches').query({ city: CITY });
    expect(list.body.data.coaches).toEqual([]);
    const cities = await request(app).get('/api/coaching/cities');
    expect(cities.body.data.cities.some((c) => c.id === CITY_ID)).toBe(false);
    expect((await request(app).get(`/api/coaches/${ids.rohan}`)).status).toBe(404);
  });
});

describe('admin review', () => {
  it('lists pending applications and shows everything except the file itself', async () => {
    const res = await request(app)
      .get('/api/admin/coaches')
      .set(ADMIN)
      .query({ status: 'pending' });
    expect(res.status).toBe(200);
    const mine = res.body.data.coaches.find((c) => c.id === ids.rohan);
    expect(mine).toMatchObject({
      status: 'pending',
      email: ids.rohanEmail,
      verification: { idType: 'pan', idLast4: '12AB', verified: false },
      idDocument: { available: true, deleteAfter: null },
    });
    expect(JSON.stringify(mine)).not.toContain('private/coach-id-docs');
  });

  it('gives a short-lived link to the ID file and logs every view', async () => {
    const res = await request(app).get(`/api/admin/coaches/${ids.rohan}/id-document`).set(ADMIN);
    expect(res.status).toBe(200);
    expect(res.body.data.url).toMatch(/^https:\/\//);
    const minutes = (new Date(res.body.data.expiresAt) - Date.now()) / 60_000;
    expect(minutes).toBeGreaterThan(8);
    expect(minutes).toBeLessThanOrEqual(10);

    const logs = await collection(COLLECTIONS.COACH_ID_DOC_ACCESS_LOGS)
      .where('coachId', '==', ids.rohan)
      .get();
    expect(logs.docs.map((d) => d.data())).toEqual([
      expect.objectContaining({ adminUid: FAKE.ADMIN_UID, action: 'view' }),
    ]);
  });

  it('approves: creates the email login with the coach role and sends the password link', async () => {
    const res = await request(app).post(`/api/admin/coaches/${ids.rohan}/approve`).set(ADMIN);
    expect(res.status).toBe(200);
    expect(res.body.data.passwordEmailSent).toBe(true);
    const { coach } = res.body.data;
    expect(coach).toMatchObject({ status: 'approved', verification: { verified: true } });
    ids.rohanUid = coach.uid;

    const account = state.accounts.get(coach.uid);
    expect(account).toMatchObject({ email: ids.rohanEmail, customClaims: { role: 'coach' } });
    expect(account.password).toBeUndefined();

    // The ID file is now scheduled for deletion in 30 days.
    const days = (new Date(coach.idDocument.deleteAfter) - Date.now()) / 86_400_000;
    expect(Math.round(days)).toBe(30);

    // Approving twice is refused.
    const twice = await request(app).post(`/api/admin/coaches/${ids.rohan}/approve`).set(ADMIN);
    expect(twice.status).toBe(409);
  });

  it('rejects with a reason; the person can apply again', async () => {
    const data = application({ email: email('rejected'), name: 'Test Coach Rejected' });
    const created = await apply(data);
    const id = created.body.data.applicationId;

    const noReason = await request(app).post(`/api/admin/coaches/${id}/reject`).set(ADMIN).send({});
    expect(noReason.status).toBe(400);

    const res = await request(app)
      .post(`/api/admin/coaches/${id}/reject`)
      .set(ADMIN)
      .send({ reason: 'ID photo is not readable' });
    expect(res.body.data.coach).toMatchObject({
      status: 'rejected',
      rejectionReason: 'ID photo is not readable',
    });
    expect(res.body.data.coach.idDocument.deleteAfter).toBeTruthy();

    expect((await apply(application({ email: data.email }))).status).toBe(201);
  });

  it('adds a coach directly (featured), approved with a login', async () => {
    const res = await multipart(
      '/api/admin/coaches',
      {
        ...profile({
          name: 'Test Coach Sneha',
          gender: 'female',
          sportIds: [CRICKET, FOOTBALL],
          experienceYears: 6,
          modes: ['home'],
          venues: [],
          homeAreas: [],
          homeWholeCity: true,
          area: 'Manish Nagar',
          prices: [{ mode: 'home', format: 'group', pricePerMonth: 2000 }],
        }),
        city: 'TESTCOACH CITY', // same city, typed differently
        email: email('sneha'),
        phone: '+91 91234 56789',
        idType: 'driving_licence',
        idLast4: '0042',
        featured: true,
        featuredRank: 1,
      },
      { photo: PHOTO },
      ADMIN,
    );
    expect(res.status).toBe(201);
    expect(res.body.data.coach).toMatchObject({
      status: 'approved',
      source: 'admin',
      city: { id: CITY_ID, name: CITY },
      featured: true,
      featuredRank: 1,
      idDocument: { available: false },
    });
    ids.sneha = res.body.data.coach.id;

    const dupLogin = await multipart(
      '/api/admin/coaches',
      { ...profile(), email: ids.rohanEmail, phone: '9876543210', idType: 'pan', idLast4: '1111' },
      {},
      ADMIN,
    );
    expect(dupLogin.status).toBe(409);
  });
});

describe('public listing and profile', () => {
  it('lists approved coaches in the city: featured first, then area, then experience', async () => {
    const other = await multipart(
      '/api/admin/coaches',
      {
        ...profile({
          name: 'Test Coach Veteran',
          experienceYears: 25,
          area: 'Wardha Road',
          modes: ['venue'],
          homeAreas: [],
          venues: [{ type: 'other', name: 'Test Ground Two', area: 'Wardha Road' }],
          prices: [{ mode: 'venue', format: 'one_to_one', pricePerMonth: 3000 }],
        }),
        email: email('veteran'),
        phone: '9000000001',
        idType: 'passport',
        idLast4: 'Z123',
      },
      {},
      ADMIN,
    );
    expect(other.status).toBe(201);
    ids.veteran = other.body.data.coach.id;

    const list = async (query) =>
      (
        await request(app)
          .get('/api/coaches')
          .query({ city: CITY, ...query })
      ).body;

    const nearDharampeth = await list({ area: 'dharampeth' });
    expect(nearDharampeth.data.coaches.map((c) => c.id)).toEqual([
      ids.sneha, // featured
      ids.rohan, // teaches in Dharampeth
      ids.veteran, // more experience, other area
    ]);
    expect(nearDharampeth.meta).toEqual({ total: 3, nextCursor: null });

    const card = nearDharampeth.data.coaches[1];
    expect(card).toEqual({
      id: ids.rohan,
      name: 'Test Coach Rohan',
      initials: 'TR',
      photoUrl: expect.stringMatching(/^https:\/\//),
      sports: [{ id: CRICKET, name: 'Test Coaching Cricket' }],
      experienceYears: 8,
      gender: 'male',
      modes: ['venue', 'home'],
      ageGroups: ['kids', 'adults'],
      city: { id: CITY_ID, name: CITY },
      area: 'Dharampeth',
      trial: { available: false, priceFrom: null, priceLabel: null },
      featured: false,
    });

    // Filters, search and paging.
    expect((await list({ mode: 'home' })).data.coaches.map((c) => c.id)).toEqual([
      ids.sneha,
      ids.rohan,
    ]);
    expect((await list({ sport: FOOTBALL })).data.coaches.map((c) => c.id)).toEqual([ids.sneha]);
    expect((await list({ gender: 'female' })).data.coaches).toHaveLength(1);
    expect((await list({ q: 'test ground two' })).data.coaches.map((c) => c.id)).toEqual([
      ids.veteran,
    ]);
    const page1 = await list({ limit: 2 });
    expect(page1.meta).toEqual({ total: 3, nextCursor: 2 });
    expect((await list({ limit: 2, cursor: 2 })).data.coaches).toHaveLength(1);
    expect(
      (await request(app).get('/api/coaches').query({ city: 'No Such City' })).body.data.coaches,
    ).toEqual([]);
  });

  it('shows the city with its areas in the picker', async () => {
    const res = await request(app).get('/api/coaching/cities');
    const city = res.body.data.cities.find((c) => c.id === CITY_ID);
    expect(city.name).toBe(CITY);
    expect(city.areas).toEqual(
      expect.arrayContaining(['Dharampeth', 'Civil Lines', 'Sadar', 'Manish Nagar', 'Wardha Road']),
    );
  });

  it('returns the values for the list filters', async () => {
    const res = await request(app).get('/api/coaching/filters');
    expect(res.status).toBe(200);
    const values = res.body.data;
    expect(Object.keys(values)).toEqual(['sport', 'mode', 'ageGroup', 'gender']);
    expect(values.sport).toEqual(expect.arrayContaining([CRICKET, FOOTBALL]));
    expect(values.mode).toEqual(['venue', 'home']);
    expect(values.ageGroup).toEqual(['kids', 'teens', 'adults']);
    expect(values.gender).toEqual(['male', 'female', 'other']);
  });

  it('shows the public profile without private details', async () => {
    const res = await request(app).get(`/api/coaches/${ids.rohan}`);
    expect(res.status).toBe(200);
    const { coach } = res.body.data;
    expect(coach.venues).toEqual([
      expect.objectContaining({ type: 'turf', turfId: FAKE.TURF_ID, name: 'Test Turf Alpha' }),
      {
        key: 'other:test-city-ground',
        type: 'other',
        name: 'Test City Ground',
        address: 'Near Lake',
        area: 'Sadar',
      },
    ]);
    expect(coach.prices).toEqual([
      { mode: 'venue', format: 'group', pricePerMonth: 2500 },
      { mode: 'home', format: 'one_to_one', pricePerMonth: 4000 },
    ]);
    const text = JSON.stringify(coach);
    for (const secret of [ids.rohanEmail, '9876543210', '12AB', 'idDoc', 'private/']) {
      expect(text).not.toContain(secret);
    }
  });
});

describe("the coach's own profile", () => {
  const COACH = () => bearer('coach', ids.rohanUid);

  it('returns the coach role from /auth/me and the own profile', async () => {
    const me = await request(app).get('/api/auth/me').set(COACH());
    expect(me.body.data).toMatchObject({
      role: 'coach',
      needsProfile: false,
      profile: { id: ids.rohan, status: 'approved', email: ids.rohanEmail },
    });

    const own = await request(app).get('/api/coaches/me').set(COACH());
    expect(own.body.data.coach).toMatchObject({ phone: '+919876543210', status: 'approved' });

    expect((await request(app).get('/api/coaches/me').set(USER)).status).toBe(403);
  });

  it('edits the profile: changes are live, unsent fields are kept, rules still apply', async () => {
    const res = await request(app)
      .patch('/api/coaches/me')
      .set(COACH())
      .send({ bio: 'Now coaching U-14 teams too.', experienceYears: 9 });
    expect(res.status).toBe(200);
    expect(res.body.data.coach).toMatchObject({
      bio: 'Now coaching U-14 teams too.',
      experienceYears: 9,
    });
    expect(res.body.data.coach.venues).toHaveLength(2); // not wiped by the partial update
    expect(res.body.data.coach.homeAreas).toEqual(['Civil Lines']);

    const broken = await request(app)
      .patch('/api/coaches/me')
      .set(COACH())
      .send({ modes: ['venue'] });
    expect(broken.status).toBe(400);
    expect(broken.body.error.message).toBe('Home areas are only for @Home coaching');

    const notAllowed = await request(app)
      .patch('/api/coaches/me')
      .set(COACH())
      .send({ featured: true });
    expect(notAllowed.status).toBe(400);

    const pub = await request(app).get(`/api/coaches/${ids.rohan}`);
    expect(pub.body.data.coach.experienceYears).toBe(9);
  });

  it('replaces the photo and deletes the old file', async () => {
    const before = await coachDoc(ids.rohan);
    const res = await request(app)
      .put('/api/coaches/me/photo')
      .set(COACH())
      .attach('photo', png(400, 400), { filename: 'new.png', contentType: 'image/png' });
    expect(res.status).toBe(200);
    const after = await coachDoc(ids.rohan);
    expect(after.photoPath).not.toBe(before.photoPath);
    expect(await fileExists(before.photoPath)).toBe(false);
    expect(await fileExists(after.photoPath)).toBe(true);
  });

  it('suspension hides the coach, signs them out and blocks edits; reinstating restores it', async () => {
    const res = await request(app)
      .post(`/api/admin/coaches/${ids.rohan}/suspend`)
      .set(ADMIN)
      .send({ reason: 'Complaint under review' });
    expect(res.body.data.coach.status).toBe('suspended');
    expect(state.accounts.get(ids.rohanUid).revoked).toBe(true);

    expect((await request(app).get(`/api/coaches/${ids.rohan}`)).status).toBe(404);
    const own = await request(app).get('/api/coaches/me').set(COACH());
    expect(own.body.data.coach).toMatchObject({
      status: 'suspended',
      suspendedReason: 'Complaint under review',
    });
    const edit = await request(app).patch('/api/coaches/me').set(COACH()).send({ bio: 'x' });
    expect(edit.status).toBe(403);

    const back = await request(app).post(`/api/admin/coaches/${ids.rohan}/reinstate`).set(ADMIN);
    expect(back.body.data.coach).toMatchObject({ status: 'approved', suspendedReason: null });
    expect((await request(app).get(`/api/coaches/${ids.rohan}`)).status).toBe(200);
  });

  it('admins can resend the password link', async () => {
    const res = await request(app)
      .post(`/api/admin/coaches/${ids.rohan}/send-password-link`)
      .set(ADMIN);
    expect(res.body.data).toEqual({ emailSent: true });
  });
});

describe('cities: duplicates are merged by admins', () => {
  it('merges a duplicate city into the main one and keeps its name as an alias', async () => {
    const dup = await apply(application({ email: email('dup'), city: 'Testcoach Cty' })); // typo
    const dupId = dup.body.data.applicationId;
    expect((await coachDoc(dupId)).cityId).toBe('testcoach-cty');

    const merged = await request(app)
      .post('/api/admin/coaching/cities/testcoach-cty/merge')
      .set(ADMIN)
      .send({ intoCityId: CITY_ID });
    expect(merged.status).toBe(200);
    expect(merged.body.data.city.aliases).toContain('testcoach-cty');
    expect((await coachDoc(dupId)).cityId).toBe(CITY_ID);

    // Typing the old spelling again now finds the main city.
    const again = await apply(application({ email: email('dup2'), city: 'testcoach cty' }));
    expect((await coachDoc(again.body.data.applicationId)).cityId).toBe(CITY_ID);

    const renamed = await request(app)
      .patch(`/api/admin/coaching/cities/${CITY_ID}`)
      .set(ADMIN)
      .send({ name: 'Testcoach City Renamed' });
    expect(renamed.body.data.city.name).toBe('Testcoach City Renamed');
    await request(app)
      .patch(`/api/admin/coaching/cities/${CITY_ID}`)
      .set(ADMIN)
      .send({ name: CITY });
  });
});

describe('ID files are deleted after the retention period', () => {
  it('purges files whose deletion date has passed and keeps the verification record', async () => {
    const before = await coachDoc(ids.rohan);
    expect(await fileExists(before.idDocPath)).toBe(true);
    await collection(COLLECTIONS.COACHES)
      .doc(ids.rohan)
      .update({ idDocDeleteAfter: new Date(Date.now() - 1000) });

    const result = await coachesService.purgeExpiredIdDocuments();
    expect(result.deleted).toBeGreaterThanOrEqual(1);

    const after = await coachDoc(ids.rohan);
    expect(after).toMatchObject({ idDocPath: null, idType: 'pan', idLast4: '12AB' });
    expect(after.idDocDeletedAt).toBeTruthy();
    expect(await fileExists(before.idDocPath)).toBe(false);

    const link = await request(app).get(`/api/admin/coaches/${ids.rohan}/id-document`).set(ADMIN);
    expect(link.status).toBe(404);
    expect(link.body.error.message).toBe(
      'The ID document was deleted after the verification period.',
    );
  });
});
