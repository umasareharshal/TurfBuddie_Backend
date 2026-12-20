/**
 * Account deletion requests (src/modules/account): the account holder asks, sees and withdraws
 * a request; admins list and decide it; both sides are notified. Firestore is a tiny in-memory
 * fake; notifications are recorded.
 */
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ store: new Map(), notified: [] }));

vi.mock('#src/infrastructure/firebase.js', async (importOriginal) => {
  const snapshot = (path) => ({
    exists: state.store.has(path),
    id: path.split('/').pop(),
    data: () => structuredClone(state.store.get(path)),
  });
  const write = (path, data, options = {}) => {
    // Server timestamps are not needed here: keep plain values only.
    const clean = Object.fromEntries(
      Object.entries(data).filter(([, v]) => !v?.constructor?.name?.endsWith('Transform')),
    );
    state.store.set(path, options.merge ? { ...(state.store.get(path) ?? {}), ...clean } : clean);
  };
  const ref = (path) => ({ path, id: path.split('/').pop(), get: async () => snapshot(path) });
  const query = (name, filters = []) => ({
    where: (...f) => query(name, [...filters, f]),
    get: async () => ({
      docs: [...state.store.keys()]
        .filter((p) => p.startsWith(`${name}/`))
        .filter((p) => filters.every(([field, , value]) => state.store.get(p)[field] === value))
        .map(snapshot),
    }),
  });
  return {
    ...(await importOriginal()),
    getAdminAuth: () => ({
      async verifyIdToken(token) {
        const match = /^test:(admin|owner|coach|user):(.+)$/.exec(token);
        if (!match) throw Object.assign(new Error('bad'), { code: 'auth/argument-error' });
        return {
          uid: match[2],
          email: `${match[2]}@example.com`,
          ...(match[1] === 'admin' && { admin: true }),
          ...(['owner', 'coach'].includes(match[1]) && { role: match[1] }),
        };
      },
    }),
    getDb: () => ({
      collection: (name) => ({ doc: (id) => ref(`${name}/${id}`), ...query(name) }),
      runTransaction: (work) =>
        work({ get: (r) => r.get(), set: (r, data, options) => write(r.path, data, options) }),
    }),
  };
});
vi.mock('#src/modules/notifications/role-notifications.js', () => ({
  roleNotifications: {
    accountDeletionRequested: async (r) => state.notified.push(['admins', r.status]),
    accountDeletionStatus: async (r) => state.notified.push([`${r.role}:${r.uid}`, r.status]),
  },
}));
vi.mock('#src/modules/users/users.repository.js', () => ({
  usersRepository: { findById: async () => ({ name: 'Asha Player' }) },
}));
vi.mock('#src/modules/owners/owners.repository.js', () => ({
  ownersRepository: { findById: async () => ({ name: 'Ravi Owner' }) },
}));

const { createApp } = await import('#src/app.js');
const app = createApp();
const as = (role, uid) => ({ Authorization: `Bearer test:${role}:${uid}` });
const USER = as('user', 'player1');
const OWNER = as('owner', 'owner1');
const ADMIN = as('admin', 'admin1');

beforeEach(() => {
  state.store.clear();
  state.notified.length = 0;
});

describe('account deletion requests', () => {
  it('request, see it, refuse a second one, withdraw', async () => {
    expect((await request(app).get('/api/account/deletion-request').set(USER)).body.data).toEqual({
      request: null,
    });
    const created = await request(app)
      .post('/api/account/deletion-request')
      .set(USER)
      .send({ reason: 'Not using it' });
    expect(created.status).toBe(201);
    expect(created.body.data.request).toMatchObject({
      uid: 'player1',
      role: 'user',
      name: 'Asha Player',
      email: 'player1@example.com',
      reason: 'Not using it',
      status: 'pending',
    });
    expect(state.notified).toEqual([
      ['admins', 'pending'],
      ['user:player1', 'pending'],
    ]);
    expect(
      (await request(app).post('/api/account/deletion-request').set(USER).send({})).status,
    ).toBe(409);
    const cancelled = await request(app).delete('/api/account/deletion-request').set(USER);
    expect(cancelled.body.data.request.status).toBe('cancelled');
    // A new request may follow; the history keeps every step.
    const again = await request(app).post('/api/account/deletion-request').set(USER).send({});
    expect(again.body.data.request.history.map((h) => h.status)).toEqual([
      'pending',
      'cancelled',
      'pending',
    ]);
  });

  it('admins list and decide; invalid moves are refused; the account holder is told', async () => {
    await request(app).post('/api/account/deletion-request').set(OWNER).send({});
    await request(app).post('/api/account/deletion-request').set(USER).send({});
    state.notified.length = 0;

    const list = await request(app)
      .get('/api/admin/account-deletions')
      .query({ status: 'pending', limit: 1 })
      .set(ADMIN);
    expect(list.status).toBe(200);
    expect(list.body.data.requests).toHaveLength(1);
    expect(list.body.meta).toEqual({ total: 2, nextCursor: 1 });
    expect((await request(app).get('/api/admin/account-deletions').set(OWNER)).status).toBe(403);

    expect(
      (
        await request(app)
          .patch('/api/admin/account-deletions/owner1')
          .set(ADMIN)
          .send({ status: 'completed' })
      ).status,
    ).toBe(400); // pending -> completed skips approval
    const approved = await request(app)
      .patch('/api/admin/account-deletions/owner1')
      .set(ADMIN)
      .send({ status: 'approved', note: 'Settling payouts first' });
    expect(approved.body.data.request).toMatchObject({
      role: 'owner',
      status: 'approved',
      adminNote: 'Settling payouts first',
      decidedBy: 'admin1',
    });
    await request(app)
      .patch('/api/admin/account-deletions/owner1')
      .set(ADMIN)
      .send({ status: 'completed' });
    expect(state.notified).toEqual([
      ['owner:owner1', 'approved'],
      ['owner:owner1', 'completed'],
    ]);
    // Approved / completed requests can't be withdrawn by the account holder.
    expect((await request(app).delete('/api/account/deletion-request').set(OWNER)).status).toBe(
      409,
    );
  });
});
