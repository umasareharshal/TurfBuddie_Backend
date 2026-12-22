/**
 * In-app notifications (src/modules/notifications/inbox.*): every push is stored for its
 * recipient with role, read state and data (also when the account has no device or push is
 * off), and GET /api/notifications pages them by cursor with unread / role filters,
 * read / unread, read-all and delete. The inbox repository runs in memory.
 */
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  inbox: new Map(), // uid -> [{ id, ...data }] (insertion order = oldest first)
  pushes: [],
  seq: 0,
  tokens: new Map(), // uid -> [token]
}));

vi.mock('#src/infrastructure/firebase.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getAdminAuth: () => ({
    async verifyIdToken(token) {
      const match = /^test:(admin|owner|coach|user):(.+)$/.exec(token);
      if (!match) throw Object.assign(new Error('bad'), { code: 'auth/argument-error' });
      return {
        uid: match[2],
        ...(match[1] === 'admin' && { admin: true }),
        ...(['owner', 'coach'].includes(match[1]) && { role: match[1] }),
      };
    },
  }),
  getAdminMessaging: () => ({
    async sendEachForMulticast(message) {
      state.pushes.push(message);
      return {
        responses: message.tokens.map(() => ({ success: true, messageId: 'm1' })),
        successCount: message.tokens.length,
        failureCount: 0,
      };
    },
  }),
}));
vi.mock('#src/modules/owners/owners.repository.js', () => ({
  ownersRepository: { findById: async () => null },
}));
vi.mock('#src/modules/notifications/push-recipients.js', () => ({
  async resolvePushRecipient({ uid = null } = {}, { withTokens = true } = {}) {
    return {
      uid,
      tokens: uid && withTokens ? (state.tokens.get(uid) ?? []) : [],
      prune: async () => {},
    };
  },
}));
vi.mock('#src/modules/notifications/inbox.repository.js', () => {
  const list = (uid) => state.inbox.get(uid) ?? [];
  const newestFirst = (uid) => list(uid).slice().reverse();
  return {
    inboxRepository: {
      async create(uid, data, { id: fixedId = null } = {}) {
        if (fixedId && list(uid).some((n) => n.id === fixedId)) {
          return { id: fixedId, created: false };
        }
        state.seq += 1;
        const id = fixedId ?? `n${String(state.seq).padStart(3, '0')}`;
        const createdAt = new Date(Date.UTC(2026, 11, 20, 10, 0, state.seq));
        state.inbox.set(uid, [
          ...list(uid),
          { id, ...data, read: false, isRead: false, readAt: null, createdAt },
        ]);
        return { id, created: true };
      },
      async setPushStatus(uid, id, pushStatus) {
        const n = list(uid).find((x) => x.id === id);
        if (n) n.pushStatus = pushStatus;
      },
      async listChunk(uid, { afterId, limit }) {
        const all = newestFirst(uid);
        let start = 0;
        if (afterId) {
          const i = all.findIndex((n) => n.id === afterId);
          if (i === -1) return { items: [], cursorFound: false };
          start = i + 1;
        }
        return { items: all.slice(start, start + limit).map((n) => ({ ...n })), cursorFound: true };
      },
      async count(uid) {
        return list(uid).length;
      },
      async unreadCount(uid) {
        return list(uid).filter((n) => !n.read).length;
      },
      async setRead(uid, id, read) {
        const n = list(uid).find((x) => x.id === id);
        if (!n) return null;
        Object.assign(n, { read, readAt: read ? new Date() : null });
        return { ...n };
      },
      async markAllRead(uid, match = () => true) {
        const unread = list(uid).filter((n) => !n.read && match(n));
        for (const n of unread) Object.assign(n, { read: true, readAt: new Date() });
        return unread.length;
      },
      async remove(uid, id) {
        const before = list(uid).length;
        state.inbox.set(
          uid,
          list(uid).filter((n) => n.id !== id),
        );
        return list(uid).length < before;
      },
    },
  };
});

const { createApp } = await import('#src/app.js');
const { pushProvider } = await import('#src/modules/notifications/providers/push.provider.js');
const { inboxService, MAX_SCAN } = await import('#src/modules/notifications/inbox.service.js');

const app = createApp();
const OWNER = 'testOwnerUid000000000001';
const USER = 'testUserUid0000000000001';
const as = (role, uid) => ({ Authorization: `Bearer test:${role}:${uid}` });
const send = (to, event = 'booking_confirmed', extra = {}) =>
  pushProvider.send({
    to,
    title: `Title ${event}`,
    body: 'Body',
    data: { screen: 'order', orderId: 'o1', shareIndex: 0 },
    event,
    ref: { orderId: 'o1' },
    ...extra,
  });

beforeEach(() => {
  state.inbox.clear();
  state.pushes.length = 0;
  state.tokens.clear();
  state.seq = 0;
});

describe('storing notifications', () => {
  it('stores every push with role, data and read state, and sends its id to the device', async () => {
    state.tokens.set(OWNER, ['tok-owner-xxxxxxxxxxxxxxxxxxxxxxxxx']);
    expect(await send({ uid: OWNER, kind: 'owner' }, 'owner_new_booking')).toMatchObject({
      status: 'sent',
    });
    const [stored] = state.inbox.get(OWNER);
    expect(stored).toMatchObject({
      recipientUid: OWNER,
      recipientRole: 'owner',
      type: 'owner_new_booking',
      title: 'Title owner_new_booking',
      screen: 'order',
      data: { screen: 'order', orderId: 'o1', shareIndex: '0' },
      ref: { orderId: 'o1' },
      read: false,
    });
    expect(state.pushes[0].data).toMatchObject({
      notificationId: stored.id,
      type: 'owner_new_booking',
    });
  });

  it('stores it even without a device; coach / admin roles are kept; the test push is not stored', async () => {
    expect(await send({ uid: USER })).toEqual({ status: 'skipped', reason: 'no device' });
    await send({ uid: 'coachUid', role: 'coach' }, 'trial_booked_coach');
    await send({ uid: 'adminUid', role: 'admin' }, 'account_deletion_requested');
    await send({ uid: USER }, 'test');
    expect(state.inbox.get(USER)).toHaveLength(1);
    expect(state.inbox.get('coachUid')[0].recipientRole).toBe('coach');
    expect(state.inbox.get('adminUid')[0].recipientRole).toBe('admin');
    // No account (a teammate typed in by phone without the app): nothing to store.
    expect(await send({ phone: '+919000000009' })).toEqual({
      status: 'skipped',
      reason: 'no account',
    });
  });
});

describe('GET /api/notifications', () => {
  async function seed() {
    for (let i = 0; i < 5; i += 1) await send({ uid: OWNER, kind: 'owner' }, `owner_event_${i}`);
    await send({ uid: OWNER, role: 'user' }, 'booking_confirmed'); // same account, player side
  }

  it('pages newest first by cursor with unread count and total', async () => {
    await seed();
    const first = await request(app)
      .get('/api/notifications')
      .query({ limit: 4 })
      .set(as('owner', OWNER));
    expect(first.status).toBe(200);
    expect(first.body.data.notifications.map((n) => n.type)).toEqual([
      'booking_confirmed',
      'owner_event_4',
      'owner_event_3',
      'owner_event_2',
    ]);
    expect(first.body.meta).toMatchObject({ limit: 4, hasMore: true, unreadCount: 6, total: 6 });
    expect(first.body.data.notifications[0]).toMatchObject({
      id: expect.any(String),
      role: 'user',
      read: false,
      readAt: null,
      createdAt: expect.any(String),
      screen: 'order',
    });

    const second = await request(app)
      .get('/api/notifications')
      .query({ limit: 4, cursor: first.body.meta.nextCursor })
      .set(as('owner', OWNER));
    expect(second.body.data.notifications.map((n) => n.type)).toEqual([
      'owner_event_1',
      'owner_event_0',
    ]);
    expect(second.body.meta).toMatchObject({ hasMore: false, nextCursor: null });

    const bad = await request(app)
      .get('/api/notifications')
      .query({ cursor: 'nope' })
      .set(as('owner', OWNER));
    expect(bad.status).toBe(400);
  });

  it('filters by role and unread; marks read / unread / all; deletes', async () => {
    await seed();
    const ownerOnly = await request(app)
      .get('/api/notifications')
      .query({ role: 'owner', limit: 10 })
      .set(as('owner', OWNER));
    expect(ownerOnly.body.data.notifications).toHaveLength(5);
    expect(ownerOnly.body.meta.total).toBeNull();

    const [latest] = state.inbox.get(OWNER).slice(-1);
    const read = await request(app)
      .patch(`/api/notifications/${latest.id}/read`)
      .set(as('owner', OWNER));
    expect(read.status).toBe(200);
    expect(read.body.data).toMatchObject({
      notification: { id: latest.id, read: true },
      unreadCount: 5,
    });

    const unread = await request(app)
      .get('/api/notifications')
      .query({ unread: 'true', limit: 2 })
      .set(as('owner', OWNER));
    expect(unread.body.data.notifications.every((n) => !n.read)).toBe(true);
    expect(unread.body.meta).toMatchObject({ unreadCount: 5, total: 5, hasMore: true });

    const again = await request(app)
      .patch(`/api/notifications/${latest.id}/read`)
      .set(as('owner', OWNER))
      .send({ read: false });
    expect(again.body.data.unreadCount).toBe(6);

    const all = await request(app)
      .post('/api/notifications/read-all')
      .set(as('owner', OWNER))
      .send({ role: 'owner' });
    expect(all.body.data).toEqual({ updated: 5, unreadCount: 1 });
    const count = await request(app).get('/api/notifications/unread-count').set(as('owner', OWNER));
    expect(count.body.data).toEqual({ unreadCount: 1 });

    const del = await request(app)
      .delete(`/api/notifications/${latest.id}`)
      .set(as('owner', OWNER));
    expect(del.body.data).toEqual({ deleted: true, unreadCount: 0 });
    expect(
      (await request(app).delete(`/api/notifications/${latest.id}`).set(as('owner', OWNER))).status,
    ).toBe(404);
    // Another account can't see or change these.
    expect(
      (
        await request(app)
          .patch(`/api/notifications/${state.inbox.get(OWNER)[0].id}/read`)
          .set(as('user', USER))
      ).status,
    ).toBe(404);
    expect((await request(app).get('/api/notifications')).status).toBe(401);
  });

  it('stops after MAX_SCAN notifications with a cursor to continue (filters without an index)', async () => {
    for (let i = 0; i < MAX_SCAN + 10; i += 1) await send({ uid: USER }, 'x');
    await inboxService.markAllRead(USER);
    const page = await inboxService.list(USER, { limit: 20, unread: true });
    expect(page.notifications).toEqual([]);
    expect(page.meta.hasMore).toBe(true);
    expect(page.meta.nextCursor).toBeTruthy();
    const rest = await inboxService.list(USER, {
      limit: 20,
      unread: true,
      cursor: page.meta.nextCursor,
    });
    expect(rest.meta.hasMore).toBe(false);
  });
});

describe('one document per push and recipient, with its push outcome', () => {
  it('a retried push (same dedup key) is stored once; each recipient gets their own document', async () => {
    state.tokens.set(USER, ['tok-user-xxxxxxxxxxxxxxxxxxxxxxxxxx']);
    const key = 'tournament_reg:reg1:user';
    await send({ uid: USER }, 'tournament_registered', { inboxKey: key });
    await send({ uid: USER }, 'tournament_registered', { inboxKey: key }); // webhook after verify
    await send({ uid: OWNER, kind: 'owner', role: 'owner' }, 'owner_tournament_registration', {
      inboxKey: 'tournament_reg:reg1:turf_owner',
    });

    expect(state.inbox.get(USER).map((n) => n.id)).toEqual([`${key}:${USER}`]);
    expect(state.inbox.get(OWNER).map((n) => n.id)).toEqual([
      `tournament_reg:reg1:turf_owner:${OWNER}`,
    ]);
    // Without a key, every call stores a new notification (as before).
    await send({ uid: USER });
    await send({ uid: USER });
    expect(state.inbox.get(USER)).toHaveLength(3);

    // Deterministic ids (with ":") work as route params; the player's copy is untouched.
    const ownerId = `tournament_reg:reg1:turf_owner:${OWNER}`;
    const read = await request(app)
      .patch(`/api/notifications/${encodeURIComponent(ownerId)}/read`)
      .set(as('owner', OWNER));
    expect(read.status).toBe(200);
    expect(read.body.data.notification).toMatchObject({ id: ownerId, isRead: true });
    expect(state.inbox.get(USER)[0].read).toBe(false);
    // The player cannot touch the owner's document.
    const foreign = await request(app)
      .patch(`/api/notifications/${encodeURIComponent(ownerId)}/read`)
      .set(as('user', USER));
    expect(foreign.status).toBe(404);
  });

  it('records pushStatus: sent with a device, skipped without one', async () => {
    state.tokens.set(USER, ['tok-user-xxxxxxxxxxxxxxxxxxxxxxxxxx']);
    await send({ uid: USER });
    await send({ uid: OWNER, kind: 'owner' }, 'owner_new_booking');
    expect(state.inbox.get(USER)[0]).toMatchObject({ pushStatus: 'sent', recipientId: USER });
    expect(state.inbox.get(OWNER)[0]).toMatchObject({ pushStatus: 'skipped', recipientId: OWNER });
  });

  it('pushStatusOf: partial when some devices failed', async () => {
    const { pushStatusOf } = await import('#src/modules/notifications/providers/push.provider.js');
    expect(pushStatusOf({ status: 'sent', failedDevices: 0 })).toBe('sent');
    expect(pushStatusOf({ status: 'sent', failedDevices: 1 })).toBe('partial');
    expect(pushStatusOf({ status: 'failed' })).toBe('failed');
    expect(pushStatusOf({ status: 'skipped', reason: 'no device' })).toBe('skipped');
  });

  it('GET shows recipientId, recipientRole (app names), isRead, pushStatus; unreadOnly and turf_owner work', async () => {
    await send({ uid: OWNER, kind: 'owner' }, 'owner_new_booking');
    await send({ uid: OWNER, role: 'user' }, 'booking_confirmed');
    const res = await request(app)
      .get('/api/notifications')
      .query({ role: 'turf_owner', unreadOnly: 'true' })
      .set(as('owner', OWNER));
    expect(res.status).toBe(200);
    expect(res.body.data.notifications).toHaveLength(1);
    expect(res.body.data.notifications[0]).toMatchObject({
      type: 'owner_new_booking',
      recipientId: OWNER,
      recipientRole: 'turf_owner',
      role: 'owner',
      isRead: false,
      read: false,
      pushStatus: 'skipped',
      metadata: { orderId: 'o1' },
    });
    const admin = await request(app)
      .get('/api/notifications')
      .query({ role: 'turf_admin' })
      .set(as('admin', 'adminUid'));
    expect(admin.status).toBe(200);
    const bad = await request(app)
      .get('/api/notifications')
      .query({ role: 'superuser' })
      .set(as('owner', OWNER));
    expect(bad.status).toBe(400);
    // Another account never sees the owner's notifications (its own subcollection).
    const other = await request(app).get('/api/notifications').set(as('user', USER));
    expect(other.body.data.notifications).toHaveLength(0);
  });
});
