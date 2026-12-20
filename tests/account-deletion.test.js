/**
 * Account deletion requests: the user asks, an admin processes (deactivates) or rejects, and a
 * deactivated account is locked out of every API guard. Firebase Auth and the repositories
 * are in-memory fakes; the fake verifyIdToken behaves like Firebase's with checkRevoked:
 * disabled accounts -> auth/user-disabled, tokens issued before a revoke -> auth/id-token-revoked.
 */
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => {
  const s = {
    accounts: new Map(), // uid -> { disabled, revokedAt }
    requests: new Map(), // id -> request
    users: new Map(), // uid -> user
    owners: new Set(),
    coaches: new Map(), // uid -> coach
    devices: [], // { uid, token }
    nextId: 1,
    tokenTime: 1, // "auth_time" of tokens minted now
  };
  const authError = (code) => Object.assign(new Error(code), { code });
  s.fakeAuth = {
    async verifyIdToken(token, checkRevoked) {
      const match = /^test:(admin|owner|coach|user):([^:]+)(?::(\d+))?$/.exec(token);
      if (!match) throw authError('auth/argument-error');
      const [, role, uid, issuedAt = '1'] = match;
      if (checkRevoked) {
        const account = s.accounts.get(uid);
        if (account?.disabled) throw authError('auth/user-disabled');
        if (account?.revokedAt && Number(issuedAt) <= account.revokedAt) {
          throw authError('auth/id-token-revoked');
        }
      }
      return {
        uid,
        auth_time: Number(issuedAt),
        ...(role === 'admin' && { admin: true }),
        ...(['owner', 'coach'].includes(role) && { role }),
      };
    },
    async updateUser(uid, { disabled }) {
      const account = s.accounts.get(uid);
      if (!account) throw authError('auth/user-not-found');
      account.disabled = disabled;
    },
    async revokeRefreshTokens(uid) {
      s.tokenTime += 1;
      s.accounts.get(uid).revokedAt = s.tokenTime;
    },
  };
  return s;
});

vi.mock('#src/infrastructure/firebase.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getAdminAuth: () => state.fakeAuth,
}));

vi.mock('#src/core/db/transaction.js', async (importOriginal) => ({
  ...(await importOriginal()),
  runTransaction: (work) => work({}),
}));

vi.mock('#src/modules/account/account-deletion.repository.js', () => ({
  accountDeletionRepository: {
    newId: () => `req${state.nextId++}`,
    async findById(id) {
      const r = state.requests.get(id);
      return r ? { ...r } : null;
    },
    async listByUid(uid) {
      return [...state.requests.values()]
        .filter((r) => r.uid === uid)
        .sort((a, b) => b.requestedAt - a.requestedAt)
        .map((r) => ({ ...r }));
    },
    async list(status) {
      return [...state.requests.values()].filter((r) => !status || r.status === status);
    },
    async create(id, data) {
      state.requests.set(id, { id, ...data });
    },
    async update(id, patch) {
      Object.assign(state.requests.get(id), patch);
    },
  },
}));

vi.mock('#src/modules/users/users.repository.js', () => ({
  usersRepository: {
    async findById(uid) {
      const u = state.users.get(uid);
      return u ? { ...u } : null;
    },
    async update(uid, patch) {
      Object.assign(state.users.get(uid), patch);
    },
  },
}));

vi.mock('#src/modules/owners/owners.repository.js', () => ({
  ownersRepository: {
    findById: async (uid) => (state.owners.has(uid) ? { id: uid } : null),
  },
}));

vi.mock('#src/modules/coaching/coaches.repository.js', () => ({
  coachesRepository: {
    findByUid: async (uid) => state.coaches.get(uid) ?? null,
    async update(id, patch) {
      const coach = [...state.coaches.values()].find((c) => c.id === id);
      Object.assign(coach, patch);
    },
  },
}));

vi.mock('#src/modules/notifications/push-tokens.repository.js', () => ({
  pushTokensRepository: {
    listByUser: async (uid) => state.devices.filter((d) => d.uid === uid),
    async removeTokens(tokens) {
      state.devices = state.devices.filter((d) => !tokens.includes(d.token));
    },
  },
}));

const { createApp } = await import('#src/app.js');
const app = createApp();

/** Bearer token minted "now" (after any earlier revoke). */
const as = (who) => ({ Authorization: `Bearer test:${who}:${state.tokenTime + 1}` });

beforeEach(() => {
  state.accounts.clear();
  state.requests.clear();
  state.users.clear();
  state.owners.clear();
  state.coaches.clear();
  state.devices = [{ uid: 'u1', token: 'fcm-u1' }];
  state.nextId = 1;
  state.tokenTime = 1;
  for (const uid of ['u1', 'u2', 'c1', 'o1', 'a1']) {
    state.accounts.set(uid, { disabled: false, revokedAt: 0 });
  }
  state.users.set('u1', {
    id: 'u1',
    name: 'Test Player',
    email: '',
    phone: '+910000000001',
    accountStatus: 'active',
  });
  state.owners.add('o1');
  state.coaches.set('c1', { id: 'coach1', uid: 'c1', name: 'Test Coach', status: 'approved' });
});

const ask = (who, body) =>
  request(app).post('/api/account/deletion-request').set(as(who)).send(body);

describe('POST /api/account/deletion-request (the account holder)', () => {
  it('needs a login', async () => {
    expect((await request(app).post('/api/account/deletion-request')).status).toBe(401);
  });

  it('creates one pending request; asking again returns the same one', async () => {
    const first = await ask('user:u1', { reason: 'Not using the app any more' });
    expect(first.status).toBe(201);
    expect(first.body.data.request).toMatchObject({
      status: 'pending',
      reason: 'Not using the app any more',
      canCancel: true,
    });
    const again = await ask('user:u1');
    expect(again.status).toBe(200);
    expect(again.body.data.request.id).toBe(first.body.data.request.id);
    expect(state.requests.size).toBe(1);
    expect(state.requests.get(first.body.data.request.id)).toMatchObject({
      uid: 'u1',
      role: 'user',
      name: 'Test Player',
      phone: '+910000000001',
    });
  });

  it('accepts no body; refuses unknown fields and an over-long reason', async () => {
    expect(
      (await request(app).post('/api/account/deletion-request').set(as('user:u1'))).status,
    ).toBe(201);
    expect((await ask('user:u2', { extra: 1 })).status).toBe(400);
    expect((await ask('user:u2', { reason: 'x'.repeat(501) })).status).toBe(400);
  });

  it('lets coaches ask, not owners or admins', async () => {
    expect((await ask('coach:c1')).status).toBe(201);
    expect((await ask('owner:o1')).status).toBe(403);
    expect((await ask('admin:a1')).status).toBe(403);
  });

  it('shows the latest request and lets the user withdraw a pending one', async () => {
    expect(
      (await request(app).get('/api/account/deletion-request').set(as('user:u1'))).body.data,
    ).toEqual({ request: null });
    await ask('user:u1');
    const cancel = await request(app)
      .post('/api/account/deletion-request/cancel')
      .set(as('user:u1'));
    expect(cancel.status).toBe(200);
    expect(cancel.body.data.request).toMatchObject({ status: 'cancelled', canCancel: false });
    const again = await request(app)
      .post('/api/account/deletion-request/cancel')
      .set(as('user:u1'));
    expect(again.status).toBe(409);
    // A new request can be made after withdrawing.
    expect((await ask('user:u1')).status).toBe(201);
  });
});

describe('/api/admin/accounts/deletion-requests (admin)', () => {
  it('is for admins only', async () => {
    const res = await request(app).get('/api/admin/accounts/deletion-requests').set(as('user:u1'));
    expect(res.status).toBe(403);
  });

  it('lists requests, filtered by status', async () => {
    await ask('user:u1');
    await ask('coach:c1');
    const all = await request(app).get('/api/admin/accounts/deletion-requests').set(as('admin:a1'));
    expect(all.status).toBe(200);
    expect(all.body.meta).toEqual({ count: 2 });
    const none = await request(app)
      .get('/api/admin/accounts/deletion-requests?status=processed')
      .set(as('admin:a1'));
    expect(none.body.data.requests).toEqual([]);
    const bad = await request(app)
      .get('/api/admin/accounts/deletion-requests?status=done')
      .set(as('admin:a1'));
    expect(bad.status).toBe(400);
  });

  it('processing deactivates the account and locks the user out at once', async () => {
    const { id } = (await ask('user:u1')).body.data.request;
    const oldToken = as('user:u1'); // a token the app holds from before

    const res = await request(app)
      .post(`/api/admin/accounts/deletion-requests/${id}/process`)
      .set(as('admin:a1'))
      .send({ note: 'Verified on call' });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      alreadyProcessed: false,
      cleanup: { devicesRemoved: 1, coachSuspended: false },
      request: {
        status: 'processed',
        processedBy: 'a1',
        adminNote: 'Verified on call',
        authDisabled: true,
      },
    });
    expect(state.accounts.get('u1').disabled).toBe(true);
    expect(state.users.get('u1')).toMatchObject({
      accountStatus: 'deactivated',
      deactivatedBy: 'a1',
      deletionRequestId: id,
    });
    expect(state.devices).toEqual([]);

    // Every guard refuses the account: requireAuth, optional auth, a fresh token.
    for (const headers of [oldToken, as('user:u1')]) {
      const me = await request(app).get('/api/auth/me').set(headers);
      expect(me.status).toBe(401);
      expect(me.body.error.code).toBe('ACCOUNT_DEACTIVATED');
    }

    // Processing again changes nothing.
    const again = await request(app)
      .post(`/api/admin/accounts/deletion-requests/${id}/process`)
      .set(as('admin:a1'));
    expect(again.body.data.alreadyProcessed).toBe(true);
  });

  it('suspends a coach profile when its account is deactivated', async () => {
    const { id } = (await ask('coach:c1')).body.data.request;
    const res = await request(app)
      .post(`/api/admin/accounts/deletion-requests/${id}/process`)
      .set(as('admin:a1'));
    expect(res.body.data.cleanup.coachSuspended).toBe(true);
    expect(state.coaches.get('c1').status).toBe('suspended');
  });

  it('refuses to process a withdrawn request', async () => {
    const { id } = (await ask('user:u1')).body.data.request;
    await request(app).post('/api/account/deletion-request/cancel').set(as('user:u1'));
    const res = await request(app)
      .post(`/api/admin/accounts/deletion-requests/${id}/process`)
      .set(as('admin:a1'));
    expect(res.status).toBe(409);
    expect(state.accounts.get('u1').disabled).toBe(false);
  });

  it('rejecting needs a note, keeps the account and shows the note to the user', async () => {
    const { id } = (await ask('user:u1')).body.data.request;
    const url = `/api/admin/accounts/deletion-requests/${id}/reject`;
    expect((await request(app).post(url).set(as('admin:a1')).send({})).status).toBe(400);
    const res = await request(app)
      .post(url)
      .set(as('admin:a1'))
      .send({ note: 'You have an unpaid booking' });
    expect(res.status).toBe(200);
    expect(res.body.data.request.status).toBe('rejected');
    const own = await request(app).get('/api/account/deletion-request').set(as('user:u1'));
    expect(own.body.data.request).toMatchObject({
      status: 'rejected',
      adminNote: 'You have an unpaid booking',
    });
    expect((await request(app).post(url).set(as('admin:a1')).send({ note: 'again' })).status).toBe(
      409,
    );
  });

  it('reactivating lets the user log in again', async () => {
    const { id } = (await ask('user:u1')).body.data.request;
    await request(app)
      .post(`/api/admin/accounts/deletion-requests/${id}/process`)
      .set(as('admin:a1'));
    const res = await request(app)
      .post('/api/admin/accounts/u1/reactivate')
      .set(as('admin:a1'))
      .send({ note: 'Processed by mistake' });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ uid: 'u1', accountStatus: 'active' });
    expect(res.body.data.request.reactivatedBy).toBe('a1');
    expect(state.users.get('u1').accountStatus).toBe('active');
    // Sessions from before stay revoked; a new login works.
    const me = await request(app).get('/api/account/deletion-request').set(as('user:u1'));
    expect(me.status).toBe(200);
  });
});

describe('revoked sessions', () => {
  it('answers 401 with a clear message for a token issued before the revoke', async () => {
    const old = as('user:u2');
    await state.fakeAuth.revokeRefreshTokens('u2');
    const res = await request(app).get('/api/account/deletion-request').set(old);
    expect(res.status).toBe(401);
    expect(res.body.error.message).toMatch(/session has ended/);
  });
});
