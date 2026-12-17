/**
 * Banners: admin creates (multipart, image upload to the DEV bucket), apps list active ones.
 * Firebase Auth is faked. Banner documents and images created here are deleted afterwards.
 */
import { deflateSync } from 'node:zlib';

import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const fakeAuth = vi.hoisted(() => ({
  async verifyIdToken(token) {
    const match = /^test:(admin|user):(.+)$/.exec(token);
    if (!match) throw Object.assign(new Error('bad'), { code: 'auth/argument-error' });
    return { uid: match[2], ...(match[1] === 'admin' && { admin: true }) };
  },
}));

vi.mock('#src/infrastructure/firebase.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getAdminAuth: () => fakeAuth,
}));

const { createApp } = await import('#src/app.js');
const { COLLECTIONS, collection } = await import('#src/infrastructure/collections.js');
const { deleteFile, fileExists } = await import('#src/infrastructure/storage.js');
const { FAKE, seedDataset } = await import('../fixtures/firestore-fixtures.js');

const app = createApp();
const ADMIN = { Authorization: `Bearer test:admin:${FAKE.ADMIN_UID}` };
const USER = { Authorization: `Bearer test:user:${FAKE.USER_UID}` };
const created = [];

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
  ihdr[8] = 8; // bit depth
  ihdr[9] = 0; // greyscale
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(width, 200)]);
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const post = (fields, image = png(1240, 512), headers = ADMIN) => {
  const req = request(app).post('/api/admin/banners').set(headers);
  for (const [k, v] of Object.entries(fields)) req.field(k, v);
  if (image) req.attach('image', image, { filename: 'banner.png', contentType: 'image/png' });
  return req;
};

beforeAll(async () => {
  await seedDataset();
});

afterAll(async () => {
  for (const banner of created) {
    await collection(COLLECTIONS.BANNERS).doc(banner.id).delete();
    await deleteFile(banner.imageUrl);
  }
  await seedDataset();
});

describe('POST /api/admin/banners', () => {
  it('is admin only', async () => {
    expect((await post({ url: 'https://example.com' }, png(1240, 512), {})).status).toBe(401);
    expect((await post({ url: 'https://example.com' }, png(1240, 512), USER)).status).toBe(403);
  });

  it('validates the image and the single link', async () => {
    const error = async (fields, image) => (await post(fields, image)).body.error;

    expect((await error({ url: 'https://example.com' }, null)).message).toMatch(
      /image is required/,
    );
    expect((await error({}, undefined)).message).toBe(
      'Send either url or turfId (exactly one of them).',
    );
    expect(
      (await error({ url: 'https://example.com', turfId: FAKE.TURF_ID }, undefined)).message,
    ).toBe('Send either url or turfId (exactly one of them).');
    expect((await error({ url: 'javascript:alert(1)' }, undefined)).message).toBe(
      'url must be a valid http(s) link',
    );

    const small = await error({ url: 'https://example.com' }, png(1000, 512));
    expect(small).toMatchObject({ code: 'BAD_REQUEST' });
    expect(small.message).toContain('This image is 1000 x 512 px');
    expect((await error({ url: 'https://example.com' }, png(1240, 600))).message).toContain(
      '1240 x 600',
    );

    expect((await error({ turfId: 'testNoSuchTurf' }, undefined)).code).toBe('NOT_FOUND');
    // The legacy fake turf has no `active: true` flag.
    expect((await error({ turfId: FAKE.LEGACY_TURF_ID }, undefined)).message).toBe(
      'Only active turfs can be linked to a banner.',
    );
  });

  it('creates a url banner and a turf banner (2x image)', async () => {
    const byUrl = await post({ url: 'https://www.turfbuddie.com/offers' });
    expect(byUrl.status).toBe(201);
    expect(byUrl.body.success).toBe(true);
    const urlBanner = byUrl.body.data.banner;
    created.push(urlBanner);
    expect(urlBanner).toMatchObject({
      linkType: 'url',
      url: 'https://www.turfbuddie.com/offers',
      turfId: null,
      turfName: null,
    });
    expect(await fileExists(urlBanner.imageUrl)).toBe(true);

    const byTurf = await post({ turfId: FAKE.TURF_ID }, png(2480, 1024));
    expect(byTurf.status).toBe(201);
    const turfBanner = byTurf.body.data.banner;
    created.push(turfBanner);
    expect(turfBanner).toMatchObject({
      linkType: 'turf',
      url: null,
      turfId: FAKE.TURF_ID,
      turfName: 'Test Turf Alpha',
    });

    const stored = (await collection(COLLECTIONS.BANNERS).doc(turfBanner.id).get()).data();
    expect(stored).toMatchObject({
      imageWidth: 2480,
      imageHeight: 1024,
      active: true,
      createdBy: FAKE.ADMIN_UID,
    });
  });
});

describe('GET /api/banners', () => {
  it('is public and returns image, url and turf of active banners', async () => {
    const res = await request(app).get('/api/banners');
    expect(res.status).toBe(200);
    const mine = res.body.data.banners.filter((b) => created.some((c) => c.id === b.id));
    expect(mine).toHaveLength(2);
    for (const b of mine) {
      expect(b).toEqual(
        expect.objectContaining({
          imageUrl: expect.stringMatching(/^https:\/\//),
          url: expect.toBeOneOf([null, expect.any(String)]),
          turfId: expect.toBeOneOf([null, expect.any(String)]),
        }),
      );
    }
    // Newest first.
    expect(mine.map((b) => b.linkType)).toEqual(['turf', 'url']);
  });

  it('hides banners whose turf is no longer active', async () => {
    await collection(COLLECTIONS.TURFS).doc(FAKE.TURF_ID).update({ active: false });
    const res = await request(app).get('/api/banners');
    const ids = res.body.data.banners.map((b) => b.id);
    expect(ids).toContain(created[0].id);
    expect(ids).not.toContain(created[1].id);
  });
});
