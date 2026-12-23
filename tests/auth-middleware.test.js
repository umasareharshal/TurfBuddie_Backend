import express from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';

// Fake Firebase: tokens map to decoded identities.
const TOKENS = {
  'user-token': { uid: 'u1', phone_number: '+919000000001' },
  'owner-token': { uid: 'o1', role: 'owner' },
  'coach-token': { uid: 'c1', role: 'coach' },
  'odd-role-token': { uid: 'x1', role: 'superuser' }, // unknown claims are plain users
  'legacy-owner-token': { uid: 'legacy-owner' }, // owner document, no claim yet
  'admin-token': { uid: 'a1', admin: true, email: 'admin@example.com', email_verified: true },
};

vi.mock('#src/infrastructure/firebase.js', () => ({
  getAdminAuth: () => ({
    verifyIdToken: async (token) => {
      if (TOKENS[token]) return TOKENS[token];
      if (token === 'no-credentials') throw new Error('Firebase credentials missing');
      throw Object.assign(new Error('bad token'), { code: 'auth/argument-error' });
    },
  }),
  getAdminAppCheck: () => ({
    verifyToken: async (token) => {
      if (token === 'good-app') return { appId: '1:android' };
      throw new Error('bad app check');
    },
  }),
}));

vi.mock('#src/modules/owners/owners.repository.js', () => ({
  ownersRepository: {
    findById: async (uid) => (uid === 'legacy-owner' ? { id: uid, name: 'Legacy Owner' } : null),
  },
}));

const { optionalAuth, requireAdmin, requireAuth, requireRole } =
  await import('#src/middlewares/auth.js');
const { appCheck } = await import('#src/middlewares/app-check.js');
const { signBody, verifyWebhookSignature } = await import('#src/middlewares/webhook-signature.js');
const { ipRateLimit } = await import('#src/middlewares/rate-limit.js');
const { errorHandler } = await import('#src/middlewares/error-handler.js');
const { httpLogger } = await import('#src/middlewares/http-logger.js');
const { legacyErrors } = await import('#src/core/http/legacy.js');

function buildApp() {
  const app = express();
  app.use(httpLogger);
  app.use(
    express.json({
      verify: (req, _res, buf) => {
        req.rawBody = buf;
      },
    }),
  );
  const echo = (req, res) => res.json({ auth: req.auth ?? null });
  app.get('/optional', optionalAuth(), echo);
  app.get('/user', requireAuth(), echo);
  app.get('/owner', requireRole('owner'), echo);
  app.get('/coach', requireRole('coach'), echo);
  app.get('/admin', requireAdmin(), echo);
  app.get('/legacy-admin', legacyErrors, requireAdmin(), echo);
  app.get('/app-monitor', appCheck({ mode: 'monitor' }), (req, res) => res.json({ ok: true }));
  app.get('/app-enforce', appCheck({ mode: 'enforce' }), (req, res) => res.json(req.appCheck));
  app.post(
    '/hook',
    ...verifyWebhookSignature({ header: 'x-sig', secret: () => 'test-secret-1234567890' }),
    (req, res) => res.json({ body: req.body }),
  );
  app.get(
    '/limited',
    legacyErrors,
    ipRateLimit({ windowMs: 60_000, limit: 2, enabled: true }),
    (req, res) => res.json({ ok: true }),
  );
  app.use(errorHandler);
  return app;
}

const app = buildApp();
const bearer = (token) => ({ Authorization: `Bearer ${token}` });

describe('requireAuth / optionalAuth (Bearer only)', () => {
  it('accepts a Firebase ID token and exposes the caller as req.auth', async () => {
    const res = await request(app).get('/user').set(bearer('user-token'));
    expect(res.status).toBe(200);
    expect(res.body.auth).toMatchObject({
      uid: 'u1',
      role: 'user',
      isAdmin: false,
      phoneNumber: '+919000000001',
      emailVerified: false,
    });
  });

  it('rejects missing and invalid tokens with 401', async () => {
    expect((await request(app).get('/user')).status).toBe(401);
    expect((await request(app).get('/user').set(bearer('forged'))).status).toBe(401);
  });

  it('ignores session cookies (no cookie auth any more)', async () => {
    const res = await request(app).get('/user').set('Cookie', 'session=anything; admin-session=x');
    expect(res.status).toBe(401);
  });

  it('treats anonymous and invalid callers as anonymous on optional routes', async () => {
    expect((await request(app).get('/optional')).body.auth).toBeNull();
    expect((await request(app).get('/optional').set(bearer('forged'))).body.auth).toBeNull();
    expect((await request(app).get('/optional').set(bearer('admin-token'))).body.auth.isAdmin).toBe(
      true,
    );
  });

  it('answers 500, not 401, when the server cannot verify tokens (e.g. missing credentials)', async () => {
    expect((await request(app).get('/user').set(bearer('no-credentials'))).status).toBe(500);
    expect((await request(app).get('/optional').set(bearer('no-credentials'))).status).toBe(500);
  });
});

describe('requireRole / requireAdmin', () => {
  it('lets owners and admins into owner routes, not plain users', async () => {
    expect((await request(app).get('/owner').set(bearer('owner-token'))).status).toBe(200);
    expect((await request(app).get('/owner').set(bearer('admin-token'))).status).toBe(200);
    expect((await request(app).get('/owner').set(bearer('user-token'))).status).toBe(403);
  });

  it('lets coaches into coach routes only; unknown role claims count as plain users', async () => {
    const res = await request(app).get('/coach').set(bearer('coach-token'));
    expect(res.status).toBe(200);
    expect(res.body.auth).toMatchObject({ uid: 'c1', role: 'coach', isAdmin: false });
    expect((await request(app).get('/coach').set(bearer('user-token'))).status).toBe(403);
    expect((await request(app).get('/coach').set(bearer('owner-token'))).status).toBe(403);
    expect((await request(app).get('/owner').set(bearer('coach-token'))).status).toBe(403);
    expect((await request(app).get('/coach').set(bearer('admin-token'))).status).toBe(200);
    const odd = await request(app).get('/user').set(bearer('odd-role-token'));
    expect(odd.body.auth.role).toBe('user');
  });

  it('recognises owners without the claim by their owners/{uid} document', async () => {
    const res = await request(app).get('/owner').set(bearer('legacy-owner-token'));
    expect(res.status).toBe(200);
    expect(res.body.auth).toMatchObject({ role: 'owner', ownerClaimMissing: true });
  });

  it('only lets admins into admin routes', async () => {
    expect((await request(app).get('/admin').set(bearer('admin-token'))).status).toBe(200);
    expect((await request(app).get('/admin').set(bearer('owner-token'))).status).toBe(403);
    expect((await request(app).get('/admin')).status).toBe(401);
  });

  it('answers legacy routes with the old { error } shape', async () => {
    const res = await request(app).get('/legacy-admin');
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: 'Authentication required' });
  });
});

describe('App Check', () => {
  it('monitor mode lets requests through without a token', async () => {
    expect((await request(app).get('/app-monitor')).status).toBe(200);
  });

  it('enforce mode requires a valid token', async () => {
    expect((await request(app).get('/app-enforce')).status).toBe(401);
    expect((await request(app).get('/app-enforce').set('X-Firebase-AppCheck', 'fake')).status).toBe(
      401,
    );
    const ok = await request(app).get('/app-enforce').set('X-Firebase-AppCheck', 'good-app');
    expect(ok.status).toBe(200);
    expect(ok.body.appId).toBe('1:android');
  });
});

describe('per-IP rate limit', () => {
  it('answers 429 with retryAfterSeconds and Retry-After once the limit is reached', async () => {
    expect((await request(app).get('/limited')).status).toBe(200);
    expect((await request(app).get('/limited')).status).toBe(200);
    const limited = await request(app).get('/limited');
    expect(limited.status).toBe(429);
    expect(limited.body.error).toBe('Too many requests. Please try again shortly.');
    expect(limited.body.retryAfterSeconds).toBeGreaterThan(0);
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
  });
});

describe('webhook signatures', () => {
  const body = JSON.stringify({ turfId: 't1', date: '2026-05-23' });
  const goodSig = signBody(Buffer.from(body), 'test-secret-1234567890');
  const send = (sig, payload = body, type = 'application/json') =>
    request(app).post('/hook').set('Content-Type', type).set('x-sig', sig).send(payload);

  it('accepts a correctly signed JSON body', async () => {
    const res = await send(goodSig);
    expect(res.status).toBe(200);
    expect(res.body.body.turfId).toBe('t1');
  });

  it('accepts a signed body sent as text/plain (parsed as JSON)', async () => {
    const res = await send(goodSig, body, 'text/plain');
    expect(res.status).toBe(200);
    expect(res.body.body.date).toBe('2026-05-23');
  });

  it('rejects missing or wrong signatures and tampered bodies', async () => {
    expect((await request(app).post('/hook').send(body)).status).toBe(400);
    expect((await send('deadbeef')).status).toBe(400);
    expect((await send(goodSig, body.replace('t1', 't2'))).status).toBe(400);
  });
});
