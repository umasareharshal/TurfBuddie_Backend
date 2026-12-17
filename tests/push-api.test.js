/**
 * /api/notifications: registering a device for push notifications, removing it at logout,
 * and the test push. Firebase Auth, the token store and FCM are fakes.
 */
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  devices: new Map(), // token -> { uid, platform, app }
  sent: [],
  fakeAuth: {
    async verifyIdToken(token) {
      const owner = /^test:owner:(.+)$/.exec(token);
      if (owner) return { uid: owner[1], role: 'owner' };
      const match = /^test:user:(.+)$/.exec(token);
      if (!match) throw Object.assign(new Error('bad'), { code: 'auth/argument-error' });
      return { uid: match[1] };
    },
  },
}));

vi.mock('#src/infrastructure/firebase.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getAdminAuth: () => state.fakeAuth,
}));

vi.mock('#src/modules/notifications/push-tokens.repository.js', () => ({
  pushTokensRepository: {
    async register({ uid, token, platform, app }) {
      const moved = state.devices.has(token) && state.devices.get(token).uid !== uid;
      state.devices.set(token, { uid, platform, app });
      return { moved, dropped: 0 };
    },
    async unregister(uid, token) {
      if (state.devices.get(token)?.uid !== uid) return false;
      state.devices.delete(token);
      return true;
    },
  },
}));

vi.mock('#src/modules/notifications/providers/push.provider.js', () => ({
  pushProvider: {
    async send(message) {
      state.sent.push(message);
      const mine = [...state.devices.values()].filter((d) => d.uid === message.to.uid);
      return mine.length
        ? { status: 'sent', devices: mine.length, messageId: 'm1' }
        : { status: 'skipped', reason: 'no device' };
    },
  },
}));

const { createApp } = await import('#src/app.js');
const app = createApp();

const as = (who) => ({ Authorization: `Bearer test:${who}` });
const TOKEN = `fcm-${'a'.repeat(40)}`;

beforeEach(() => {
  state.devices.clear();
  state.sent.length = 0;
});

describe('POST /api/notifications/push-tokens', () => {
  it('needs a login', async () => {
    const res = await request(app)
      .post('/api/notifications/push-tokens')
      .send({ token: TOKEN, platform: 'android' });
    expect(res.status).toBe(401);
  });

  it('registers the device for the caller; a new login on the same phone takes it over', async () => {
    const first = await request(app)
      .post('/api/notifications/push-tokens')
      .set(as('user:u1'))
      .send({ token: TOKEN, platform: 'android', app: 'player' });
    expect([first.status, first.body.data]).toEqual([201, { registered: true }]);
    expect(state.devices.get(TOKEN)).toEqual({ uid: 'u1', platform: 'android', app: 'player' });

    await request(app)
      .post('/api/notifications/push-tokens')
      .set(as('owner:o1'))
      .send({ token: TOKEN, platform: 'android', app: 'owner' });
    expect(state.devices.get(TOKEN).uid).toBe('o1');
  });

  it('validates the token and the platform', async () => {
    const short = await request(app)
      .post('/api/notifications/push-tokens')
      .set(as('user:u1'))
      .send({ token: 'abc', platform: 'android' });
    expect([short.status, short.body.error.message]).toEqual([
      400,
      'token does not look like an FCM registration token',
    ]);
    const platform = await request(app)
      .post('/api/notifications/push-tokens')
      .set(as('user:u1'))
      .send({ token: TOKEN, platform: 'symbian' });
    expect(platform.body.error.message).toBe('platform must be android, ios or web');
  });
});

describe('DELETE /api/notifications/push-tokens', () => {
  it('removes only the caller’s own device (logout)', async () => {
    state.devices.set(TOKEN, { uid: 'u1', platform: 'ios', app: null });
    const other = await request(app)
      .delete('/api/notifications/push-tokens')
      .set(as('user:u2'))
      .send({ token: TOKEN });
    expect(other.body.data).toEqual({ removed: false });
    const mine = await request(app)
      .delete('/api/notifications/push-tokens')
      .set(as('user:u1'))
      .send({ token: TOKEN });
    expect([mine.status, mine.body.data]).toEqual([200, { removed: true }]);
    expect(state.devices.size).toBe(0);
  });
});

describe('POST /api/notifications/push-tokens/test', () => {
  it('pushes to the caller’s devices and says what happened', async () => {
    const none = await request(app).post('/api/notifications/push-tokens/test').set(as('user:u1'));
    expect(none.body.data).toEqual({
      status: 'skipped',
      reason: 'no device',
      devices: 0,
      dryRun: false,
    });

    state.devices.set(TOKEN, { uid: 'o1', platform: 'android', app: 'owner' });
    const owner = await request(app)
      .post('/api/notifications/push-tokens/test')
      .set(as('owner:o1'));
    expect(owner.body.data).toEqual({ status: 'sent', devices: 1, dryRun: false });
    // Owners' profile tokens live on owners/{uid}.
    expect(state.sent.at(-1)).toMatchObject({ to: { uid: 'o1', kind: 'owner' }, event: 'test' });
  });
});
