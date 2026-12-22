/**
 * Order notifications, offline: message content (split breakdown, share, pay link, hold
 * window), the WhatsApp (HelloTick) and email channels switched on / off independently,
 * dry-run mode, missing optional emails, HelloTick template variables, failures that never
 * throw, and per-recipient idempotency (notificationDeliveries) so retries do not spam.
 *
 * Each test loads the modules with its own environment (vi.resetModules), the way the
 * server reads `.env`. HelloTick and SMTP are fakes; notificationDeliveries runs on a tiny
 * in-memory Firestore.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  store: new Map(), // "collection/id" -> data
  whatsapp: [], // { kind, phone, message | template }
  emails: [], // { to, subject, html, text }
  failWhatsApp: false,
  pushes: [], // FCM multicast messages
  deadTokens: new Set(), // tokens FCM reports as not registered
}));

vi.mock('#src/infrastructure/firebase.js', async (importOriginal) => {
  const write = (path, data, options = {}) =>
    state.store.set(path, options.merge ? { ...(state.store.get(path) ?? {}), ...data } : data);
  // update(): applies arrayRemove / delete sentinels the way Firestore does.
  const update = (path, patch) => {
    const doc = { ...(state.store.get(path) ?? {}) };
    for (const [key, value] of Object.entries(patch)) {
      const kind = value?.constructor?.name;
      if (kind === 'DeleteTransform') delete doc[key];
      else if (kind === 'ArrayRemoveTransform') {
        const gone = value.elements ?? value._elements ?? [];
        doc[key] = (doc[key] ?? []).filter((v) => !gone.includes(v));
      } else doc[key] = value;
    }
    state.store.set(path, doc);
  };
  const snapshot = (path) => ({
    exists: state.store.has(path),
    id: path.split('/').pop(),
    data: () => structuredClone(state.store.get(path)),
  });
  let autoId = 0;
  const ref = (path) => ({
    path,
    id: path.split('/').pop(),
    get: async () => snapshot(path),
    set: async (data, options) => write(path, data, options),
    update: async (data) => update(path, data),
    delete: async () => state.store.delete(path),
    // Subcollections (notificationInbox/{uid}/items): documents only, no queries.
    collection: (name) => ({
      doc: (id = `auto${(autoId += 1)}`) => ref(`${path}/${name}/${id}`),
    }),
  });
  const matches = (doc, [field, op, value]) =>
    op === 'in' ? value.includes(doc[field]) : doc[field] === value;
  const query = (name, filters = []) => ({
    where: (...filter) => query(name, [...filters, filter]),
    limit: () => query(name, filters),
    get: async () => ({
      docs: [...state.store.keys()]
        .filter(
          (p) =>
            p.split('/').length === 2 &&
            p.startsWith(`${name}/`) &&
            filters.every((f) => matches(state.store.get(p), f)),
        )
        .map(snapshot),
    }),
  });
  const db = {
    collection: (name) => ({ doc: (id) => ref(`${name}/${id}`), ...query(name) }),
    runTransaction: (work) =>
      work({
        get: (r) => r.get(),
        set: (r, data, options) => write(r.path, data, options),
        update: (r, data) => update(r.path, data),
        delete: (r) => state.store.delete(r.path),
      }),
    batch: () => {
      const ops = [];
      return {
        set: (r, data, options) => ops.push(() => write(r.path, data, options)),
        update: (r, data) => ops.push(() => update(r.path, data)),
        commit: async () => ops.forEach((op) => op()),
      };
    },
  };
  const messaging = {
    async sendEachForMulticast(message) {
      state.pushes.push(message);
      const responses = message.tokens.map((token, i) =>
        state.deadTokens.has(token)
          ? {
              success: false,
              error: { code: 'messaging/registration-token-not-registered' },
            }
          : { success: true, messageId: `projects/test/messages/${state.pushes.length}-${i}` },
      );
      return {
        responses,
        successCount: responses.filter((r) => r.success).length,
        failureCount: responses.filter((r) => !r.success).length,
      };
    },
  };
  return { ...(await importOriginal()), getDb: () => db, getAdminMessaging: () => messaging };
});

vi.mock('#src/infrastructure/hellotick.js', () => ({
  hellotick: {
    async sendText({ phone, message }) {
      if (state.failWhatsApp) throw new Error('HelloTick /api/send failed with 503');
      state.whatsapp.push({ kind: 'text', phone, message });
      return { messageId: `wamid.${state.whatsapp.length}` };
    },
    async sendTemplate({ phone, template }) {
      if (state.failWhatsApp) throw new Error('HelloTick /api/send/template failed with 503');
      state.whatsapp.push({ kind: 'template', phone, template });
      return { id: `wamid.${state.whatsapp.length}` };
    },
  },
}));

vi.mock('#src/infrastructure/mailer.js', () => ({
  isEmailConfigured: () => true,
  async sendEmail(email) {
    state.emails.push(email);
    return { messageId: `<mail${state.emails.length}@test>` };
  },
}));

const BASE_ENV = {
  HELLOTICK_API_KEY: 'test-hellotick-key',
  WHATSAPP_DELIVERY: 'hellotick',
  EMAIL_DELIVERY: 'smtp',
  WEB_APP_URL: 'https://www.turfbuddie.com',
  BOOKING_HOLD_MINUTES: '30',
  ENABLE_WHATSAPP_NOTIFICATIONS: 'true',
  ENABLE_EMAIL_NOTIFICATIONS: 'true',
  NOTIFY_SPLIT_INVITE: 'true',
  NOTIFY_SPLIT_INVITE_ORGANIZER: 'true',
  NOTIFY_BOOKING_CONFIRMED: 'true',
  NOTIFY_ORDER_CLOSED: 'true',
  HELLOTICK_SPLIT_INVITE_TEMPLATE: '',
  HELLOTICK_SPLIT_ORGANIZER_TEMPLATE: '',
  HELLOTICK_BOOKING_CONFIRMED_TEMPLATE: '',
  HELLOTICK_BOOKING_CANCELLED_TEMPLATE: '',
  HELLOTICK_BOOKING_CUSTOMER_TEMPLATE: '',
  ENABLE_PUSH_NOTIFICATIONS: 'true',
  PUSH_DELIVERY: 'fcm',
};

/** Fresh modules with this environment (config is read once, at import). */
async function load(env = {}) {
  vi.resetModules();
  Object.assign(process.env, BASE_ENV, env);
  const { orderNotifications } = await import('#src/modules/notifications/order-notifications.js');
  const { orderMessages, money, splitBreakdown } =
    await import('#src/modules/notifications/order-messages.js');
  const { normalizeOrder, newShare } = await import('#src/modules/orders/order.model.js');
  const { toEntity } = await import('#src/core/db/entity.js');
  return {
    orderNotifications,
    orderMessages,
    money,
    splitBreakdown,
    normalizeOrder,
    newShare,
    toEntity,
  };
}

/** A SPLIT order of ₹1016.50 between the organizer and two teammates (one without email). */
function splitOrder(m, overrides = {}) {
  const people = [
    { role: 'organizer', name: 'Test User', phone: '9000000001', email: 'test.user@example.com' },
    { role: 'teammate', name: 'Test Friend', phone: '9000000002', email: 'friend@example.com' },
    { role: 'teammate', name: 'No Email Pal', phone: '9000000003', email: null },
  ];
  const amounts = [33950, 33850, 33850]; // 101650 paise
  const raw = {
    userUid: 'testUserUid0000000000001',
    paymentMode: 'split',
    status: 'pending_split',
    turfId: 'testTurfId00000000000001',
    turfName: 'Test Turf Alpha',
    sport: 'Football',
    format: '7v7',
    bookingDate: '2027-03-14',
    daySlot: 'Sunday',
    monthSlot: '14 Mar',
    timeSlots: ['9 AM - 10 AM'],
    userDetails: { fullName: 'Test User', email: 'test.user@example.com', phone: '9000000001' },
    amountPaise: 101650,
    splitGroupId: 'abc123',
    splitLink: 'https://www.turfbuddie.com/split-pay/abc123',
    // Organizer: Checkout in the app. Teammates: their own Razorpay Payment Link.
    shares: people.map((p, index) =>
      m.newShare({
        index,
        ...p,
        amountPaise: amounts[index],
        ...(index === 0
          ? { razorpayOrderId: 'order_R0' }
          : { paymentLink: { id: `plink_T${index}`, url: `https://rzp.io/i/t${index}` } }),
      }),
    ),
    holdExpiresAt: '2026-12-01T11:00:00.000Z',
    ...overrides,
  };
  return m.toEntity('testOrder1', raw, m.normalizeOrder);
}

const deliveries = () =>
  [...state.store.entries()]
    .filter(([path]) => path.startsWith('notificationDeliveries/'))
    .map(([path, d]) => ({ id: path.split('/')[1], ...d }));

beforeEach(() => {
  state.store.clear();
  state.whatsapp.length = 0;
  state.emails.length = 0;
  state.failWhatsApp = false;
  state.pushes.length = 0;
  state.deadTokens.clear();
});

describe('message content', () => {
  it('tells a teammate their exact share, the breakdown, the link and the 30-minute hold', async () => {
    const m = await load();
    const order = splitOrder(m);
    expect(m.money(55800)).toBe('₹558');
    expect(m.money(101650)).toBe('₹1,016.50');
    expect(m.splitBreakdown(order)).toBe(
      '₹1,016.50 split equally between 3: ₹338.50 each, the organizer pays ₹339.50 (the extra ₹1 of rounding)',
    );

    const msg = m.orderMessages.splitInvite(order, order.shares[1]);
    expect(msg.whatsapp.text).toContain('Test User added you to a turf booking');
    expect(msg.whatsapp.text).toContain('Your share: *₹338.50*');
    // Only their own Razorpay link: never the web pay page.
    expect(msg.whatsapp.text).toContain('https://rzp.io/i/t1');
    expect(msg.whatsapp.text).not.toContain('split-pay');
    expect(msg.whatsapp.text).toContain('held for 30 minutes');
    expect(msg.whatsapp.text).toContain('everyone who paid gets a full refund');
    expect(msg.whatsapp.text).not.toContain('5-7 working days');
    expect(msg.email.subject).toBe('Test User added you to a turf booking: pay ₹338.50');
    expect(msg.email.html).toContain('Pay ₹338.50');
    expect(msg.email.text).toContain('Pay here: https://rzp.io/i/t1');
    expect(msg.email.html).not.toContain('split-pay');
    // {{1}}..{{13}}, documented in docs/notifications.md
    expect(msg.whatsapp.template.params).toEqual([
      'Test Friend',
      'Test User',
      'Test Turf Alpha',
      'Football · 7v7',
      'Sun, 14 Mar 2027',
      '9 AM - 10 AM',
      '₹1,016.50',
      3,
      '₹338.50',
      m.splitBreakdown(order),
      'https://rzp.io/i/t1',
      30,
      '4:30 pm, 1 Dec',
    ]);
  });

  it('organizer summary: no link at all (they pay in the app)', async () => {
    const m = await load();
    const order = splitOrder(m);
    const msg = m.orderMessages.splitOrganizer(order);
    for (const text of [msg.whatsapp.text, msg.email.text, msg.email.html]) {
      expect(text).not.toContain('split-pay');
      expect(text).not.toContain('rzp.io');
    }
    expect(msg.whatsapp.text).toContain('pay it in the TurfBuddie app');
    expect(msg.email.html).toContain('their own Razorpay payment link');
  });

  it('uses configured subjects and escapes HTML', async () => {
    const m = await load({ EMAIL_SPLIT_INVITE_SUBJECT: '[TB] {shareAmount} for {turfName}' });
    const order = splitOrder(m, { turfName: 'Turf <b>X</b>' });
    const msg = m.orderMessages.splitInvite(order, order.shares[1]);
    expect(msg.email.subject).toBe('[TB] ₹338.50 for Turf <b>X</b>');
    expect(msg.email.html).toContain('Turf &lt;b&gt;X&lt;/b&gt;');
  });
});

describe('split created: both channels on', () => {
  it('invites each teammate and the organizer; skips the missing email without failing', async () => {
    const m = await load();
    const results = await m.orderNotifications.splitCreated(splitOrder(m));

    expect(state.whatsapp.map((w) => w.phone)).toEqual([
      '+919000000002',
      '+919000000003',
      '+919000000001',
    ]);
    expect(state.emails.map((e) => e.to)).toEqual(['friend@example.com', 'test.user@example.com']);
    expect(results.filter((r) => r.status === 'sent')).toHaveLength(5);
    expect(results).toContainEqual(
      expect.objectContaining({
        recipient: 2,
        channel: 'email',
        status: 'skipped',
        reason: 'no email address',
      }),
    );
    expect(deliveries().find((d) => d.id === 'testOrder1_split_invite_1_whatsapp')).toMatchObject({
      status: 'sent',
      messageId: 'wamid.1',
      attempts: 1,
    });
  });

  it('is idempotent: a second call (retry / duplicate webhook) sends nothing', async () => {
    const m = await load();
    await m.orderNotifications.splitCreated(splitOrder(m));
    const again = await m.orderNotifications.splitCreated(splitOrder(m));
    expect(again.every((r) => r.status === 'duplicate')).toBe(true);
    expect(state.whatsapp).toHaveLength(3);
    expect(state.emails).toHaveLength(2);
  });
});

describe('channel and event switches', () => {
  it('ENABLE_WHATSAPP_NOTIFICATIONS=false: email only', async () => {
    const m = await load({ ENABLE_WHATSAPP_NOTIFICATIONS: 'false' });
    const results = await m.orderNotifications.splitCreated(splitOrder(m));
    expect(state.whatsapp).toEqual([]);
    expect(state.emails).toHaveLength(2);
    expect(
      results.filter((r) => r.channel === 'whatsapp').every((r) => r.reason === 'disabled'),
    ).toBe(true);
  });

  it('ENABLE_EMAIL_NOTIFICATIONS=false: WhatsApp only', async () => {
    const m = await load({ ENABLE_EMAIL_NOTIFICATIONS: 'false' });
    await m.orderNotifications.splitCreated(splitOrder(m));
    expect(state.whatsapp).toHaveLength(3);
    expect(state.emails).toEqual([]);
  });

  it('per-event switches: no teammate invites, organizer summary only', async () => {
    const m = await load({ NOTIFY_SPLIT_INVITE: 'false' });
    await m.orderNotifications.splitCreated(splitOrder(m));
    expect(state.whatsapp.map((w) => w.phone)).toEqual(['+919000000001']);
  });

  it('HelloTick without an API key is skipped, not an error', async () => {
    const m = await load({ HELLOTICK_API_KEY: '' });
    delete process.env.HELLOTICK_API_KEY;
    const results = await m.orderNotifications.splitCreated(splitOrder(m));
    expect(state.whatsapp).toEqual([]);
    expect(results.find((r) => r.channel === 'whatsapp').reason).toBe('HELLOTICK_API_KEY not set');
  });

  it('dry run (WHATSAPP_DELIVERY=log): logged, not sent, recorded as dryRun', async () => {
    const m = await load({ WHATSAPP_DELIVERY: 'log', HELLOTICK_API_KEY: '' });
    await m.orderNotifications.splitCreated(splitOrder(m));
    expect(state.whatsapp).toEqual([]);
    expect(deliveries().find((d) => d.channel === 'whatsapp')).toMatchObject({
      status: 'sent',
      dryRun: true,
    });
  });
});

describe('templates, failures and the other events', () => {
  it('sends the approved HelloTick template when one is configured', async () => {
    const m = await load({ HELLOTICK_SPLIT_INVITE_TEMPLATE: 'split_invite_v1' });
    await m.orderNotifications.splitCreated(splitOrder(m));
    const invite = state.whatsapp.find((w) => w.kind === 'template');
    expect(invite.template.name).toBe('split_invite_v1');
    expect(invite.template.components[0].parameters).toHaveLength(13);
    expect(invite.template.components[0].parameters[8]).toEqual({ type: 'text', text: '₹338.50' });
    // No organizer template configured: plain text for the organizer.
    expect(state.whatsapp.filter((w) => w.kind === 'text')).toHaveLength(1);
  });

  it('a HelloTick outage never throws, email still goes out, and a later retry sends', async () => {
    const m = await load();
    state.failWhatsApp = true;
    const results = await m.orderNotifications.splitCreated(splitOrder(m));
    expect(results.filter((r) => r.channel === 'whatsapp').map((r) => r.status)).toEqual([
      'failed',
      'failed',
      'failed',
    ]);
    expect(state.emails).toHaveLength(2);
    expect(deliveries().find((d) => d.id === 'testOrder1_split_invite_1_whatsapp')).toMatchObject({
      status: 'failed',
      error: expect.stringContaining('503'),
    });

    state.failWhatsApp = false;
    await m.orderNotifications.splitCreated(splitOrder(m));
    expect(state.whatsapp).toHaveLength(3); // failed ones retried
    expect(state.emails).toHaveLength(2); // sent ones not repeated
  });

  it('confirmed: everyone in the split, with their own paid amount', async () => {
    const m = await load();
    await m.orderNotifications.confirmed(splitOrder(m, { status: 'confirmed' }));
    expect(state.whatsapp).toHaveLength(3);
    expect(state.whatsapp[1].message).toContain('Paid: ₹338.50 (total ₹1,016.50)');
    expect(state.emails[0].subject).toBe('Booking confirmed: Test Turf Alpha, Sun, 14 Mar 2027');
  });

  it('expired: organizer and unpaid teammates; an authorized amount is refunded (not left blocked)', async () => {
    const m = await load();
    const order = splitOrder(m, { status: 'expired' });
    order.shares[1].status = 'expired';
    order.shares[1].uncapturedPaymentIds = ['pay_A1'];
    order.shares[2].status = 'captured'; // gets the refund message instead
    await m.orderNotifications.closed(order, { expired: true });
    expect(state.whatsapp.map((w) => w.phone)).toEqual(['+919000000001', '+919000000002']);
    expect(state.whatsapp[1].message).toContain('has expired');
    expect(state.whatsapp[1].message).toContain('being refunded in full');
    expect(state.whatsapp[1].message).not.toContain('released automatically');
  });

  it('a FULL order the player cancelled is not notified; NOTIFY_ORDER_CLOSED=false mutes all', async () => {
    let m = await load();
    const full = splitOrder(m, { paymentMode: 'full' });
    expect(await m.orderNotifications.closed(full, { expired: false, byPlayer: true })).toEqual([]);
    m = await load({ NOTIFY_ORDER_CLOSED: 'false' });
    expect(await m.orderNotifications.closed(splitOrder(m), { expired: true })).toEqual([]);
    expect(state.whatsapp).toEqual([]);
  });
});

// ---- push notifications (FCM) ----------------------------------------------------------------

const TOKEN = (name) => `fcm-token-${name}-${'x'.repeat(24)}`;

/** Push modules with this environment, plus helpers to give people the app. */
async function loadPush(env = {}) {
  const m = await load(env);
  const { pushTokensRepository } =
    await import('#src/modules/notifications/push-tokens.repository.js');
  const { pushProvider } = await import('#src/modules/notifications/providers/push.provider.js');
  const { pushNotifications } = await import('#src/modules/notifications/push-notifications.js');
  const register = (uid, name) =>
    pushTokensRepository.register(
      { uid, token: TOKEN(name), platform: 'android' },
      { maxDevices: 10 },
    );
  return { ...m, pushTokensRepository, pushProvider, pushNotifications, register };
}

const ORGANIZER_UID = 'testUserUid0000000000001';
const FRIEND_UID = 'testFriendUid00000000001';

describe('push notifications', () => {
  it('split invite: pushed to a teammate who has the app (found by phone), with their pay link', async () => {
    const m = await loadPush();
    state.store.set(`users/${FRIEND_UID}`, { name: 'Test Friend', phoneE164: '+919000000002' });
    await m.register(FRIEND_UID, 'friend');

    const results = await m.orderNotifications.splitCreated(splitOrder(m));

    expect(state.pushes).toHaveLength(1); // no push for the organizer's own summary
    const [push] = state.pushes;
    expect(push.tokens).toEqual([TOKEN('friend')]);
    expect(push.notification).toEqual({
      title: 'Pay your share: ₹338.50',
      body: 'Test added you to Test Turf Alpha, Sun, 14 Mar 2027 · 9 AM - 10 AM. Pay by 4:30 pm, 1 Dec to lock the slot.',
    });
    expect(push.data).toEqual({
      screen: 'order',
      orderId: 'testOrder1',
      paymentUrl: 'https://rzp.io/i/t1',
      shareIndex: '1',
      type: 'split_invite',
      notificationId: expect.any(String), // the stored in-app notification
    });
    expect(push.android).toEqual({
      priority: 'high',
      notification: { channelId: 'turfbuddie_default', sound: 'default' },
    });
    // The teammate without an account is recorded, not failed.
    expect(results).toContainEqual(
      expect.objectContaining({
        recipient: 2,
        channel: 'push',
        status: 'skipped',
        reason: 'no account',
      }),
    );
    expect(deliveries().find((d) => d.id === 'testOrder1_split_invite_1_push')).toMatchObject({
      status: 'sent',
      channel: 'push',
    });
    // A retry pushes nothing again.
    await m.orderNotifications.splitCreated(splitOrder(m));
    expect(state.pushes).toHaveLength(1);
  });

  it('a token belongs to the last account that registered it; old profile tokens are used until then', async () => {
    const m = await loadPush();
    await m.register('accountA', 'phone1');
    expect((await m.register('accountB', 'phone1')).moved).toBe(true);
    expect(await m.pushTokensRepository.listByUser('accountA')).toEqual([]);

    // Account A still has the token on its profile: it now belongs to B, so A gets nothing.
    state.store.set('users/accountA', { name: 'A', fcmToken: TOKEN('phone1') });
    expect(
      await m.pushProvider.send({ to: { uid: 'accountA' }, title: 't', body: 'b', event: 'x' }),
    ).toEqual({ status: 'skipped', reason: 'no device' });

    // A profile token nobody registered still works (users.fcmTokens and owners.fcmToken).
    state.store.set('users/accountC', { name: 'C', fcmTokens: [TOKEN('old')] });
    state.store.set('owners/ownerD', { name: 'D', fcmToken: TOKEN('owner') });
    await m.pushProvider.send({ to: { uid: 'accountC' }, title: 't', body: 'b', event: 'x' });
    await m.pushProvider.send({
      to: { uid: 'ownerD', kind: 'owner' },
      title: 't',
      body: 'b',
      event: 'x',
    });
    expect(state.pushes.map((p) => p.tokens)).toEqual([[TOKEN('old')], [TOKEN('owner')]]);

    // Logout removes only the caller's own device.
    expect(await m.pushTokensRepository.unregister('accountA', TOKEN('phone1'))).toBe(false);
    expect(await m.pushTokensRepository.unregister('accountB', TOKEN('phone1'))).toBe(true);
  });

  it('keeps at most PUSH_MAX_DEVICES_PER_USER devices: the least recently seen go', async () => {
    const m = await loadPush();
    for (const [i, name] of ['a', 'b', 'c'].entries()) {
      await m.pushTokensRepository.register(
        { uid: 'many', token: TOKEN(name), platform: 'ios' },
        { maxDevices: 2, now: new Date(Date.UTC(2026, 11, 1, 10, i)) },
      );
    }
    const left = (await m.pushTokensRepository.listByUser('many')).map((d) => d.token).sort();
    expect(left).toEqual([TOKEN('b'), TOKEN('c')]);
  });

  it('deletes tokens FCM reports as dead, registered and profile ones alike', async () => {
    const m = await loadPush();
    state.store.set('users/u1', {
      name: 'U',
      fcmToken: TOKEN('dead-profile'),
      fcmTokens: [TOKEN('dead-profile')],
    });
    await m.register('u1', 'dead-new');
    await m.register('u1', 'good');
    state.deadTokens.add(TOKEN('dead-profile')).add(TOKEN('dead-new'));

    const result = await m.pushProvider.send({
      to: { uid: 'u1' },
      title: 't',
      body: 'b',
      event: 'x',
    });

    expect(result).toMatchObject({ status: 'sent', devices: 1 });
    expect((await m.pushTokensRepository.listByUser('u1')).map((d) => d.token)).toEqual([
      TOKEN('good'),
    ]);
    expect(state.store.get('users/u1')).toEqual({ name: 'U', fcmTokens: [] });

    // Only dead devices left: nothing to send to, not a failure.
    state.deadTokens.add(TOKEN('good'));
    expect(
      await m.pushProvider.send({ to: { uid: 'u1' }, title: 't', body: 'b', event: 'x' }),
    ).toEqual({ status: 'skipped', reason: 'no valid device' });
  });

  it('ENABLE_PUSH_NOTIFICATIONS=false skips; PUSH_DELIVERY=log logs instead of sending', async () => {
    let m = await loadPush({ ENABLE_PUSH_NOTIFICATIONS: 'false' });
    await m.register('u1', 'one');
    expect(
      await m.pushProvider.send({ to: { uid: 'u1' }, title: 't', body: 'b', event: 'x' }),
    ).toEqual({ status: 'skipped', reason: 'disabled' });

    m = await loadPush({ ENABLE_PUSH_NOTIFICATIONS: 'true', PUSH_DELIVERY: 'log' });
    expect(
      await m.pushProvider.send({ to: { uid: 'u1' }, title: 't', body: 'b', event: 'x' }),
    ).toEqual({ status: 'sent', dryRun: true, devices: 1 });
    expect(state.pushes).toEqual([]);
  });

  it('share paid: the organizer sees who paid and who is missing, once per payer', async () => {
    const m = await loadPush({ PUSH_DELIVERY: 'fcm' });
    await m.register(ORGANIZER_UID, 'organizer');
    const order = splitOrder(m);
    order.shares[1].status = 'captured';

    await m.orderNotifications.sharePaid(order, 1);
    await m.orderNotifications.sharePaid(order, 1); // webhook retry
    expect(await m.orderNotifications.sharePaid(order, 0)).toEqual([]); // the organizer's own

    expect(state.pushes.map((p) => p.notification)).toEqual([
      {
        title: 'Test paid ₹338.50',
        body: '1 of 3 paid for Test Turf Alpha, Sun, 14 Mar 2027. Waiting for Test, No.',
      },
    ]);
    expect(state.pushes[0].data.type).toBe('split_share_paid');
  });

  it('payment reminder: unpaid members are asked to pay; the organizer who paid sees who is missing', async () => {
    const m = await loadPush();
    state.store.set(`users/${FRIEND_UID}`, { name: 'Test Friend', phoneE164: '+919000000002' });
    await m.register(FRIEND_UID, 'friend');
    await m.register(ORGANIZER_UID, 'organizer');
    const order = splitOrder(m);
    order.shares[0].status = 'authorized';

    await m.orderNotifications.paymentReminder(order, 10);
    await m.orderNotifications.paymentReminder(order, 5); // next job run: nothing new

    const byToken = Object.fromEntries(state.pushes.map((p) => [p.tokens[0], p.notification]));
    expect(byToken[TOKEN('friend')].title).toBe('10 min left to pay ₹338.50');
    expect(byToken[TOKEN('organizer')]).toEqual({
      title: '10 min left: 2 still to pay',
      body: 'Waiting for Test, No (Test Turf Alpha, Sun, 14 Mar 2027). Everyone who paid is refunded if they miss it.',
    });
    expect(state.pushes).toHaveLength(2);
  });

  it('pushNotifications.send: drops empty recipients, and `once` pushes at most once per person', async () => {
    const m = await loadPush();
    await m.register('p1', 'p1');
    const msg = { title: 'Hi', body: 'There', data: { screen: 'home' } };
    const first = await m.pushNotifications.send(
      'squad_picked',
      [{ uid: 'p1' }, null, { uid: null }, { uid: 'p1' }],
      msg,
      {
        once: 'squad_picked_L1',
      },
    );
    const again = await m.pushNotifications.send('squad_picked', [{ uid: 'p1' }], msg, {
      once: 'squad_picked_L1',
    });
    expect(first).toEqual([expect.objectContaining({ recipient: 'p1', status: 'sent' })]);
    expect(again).toEqual([expect.objectContaining({ recipient: 'p1', status: 'duplicate' })]);
    expect(state.pushes).toHaveLength(1);
  });
});

describe('reminder timing', () => {
  it('reads the first slot in India time and decides when a reminder is due', async () => {
    await load();
    const { gameStart, reminderDue, startsWhen, istDate } =
      await import('#src/modules/notifications/reminder-jobs.js');
    const order = { bookingDate: '2027-03-14', timeSlots: ['7 PM - 8 PM', '6 PM - 7 PM'] };
    const start = gameStart(order);
    expect(start.toISOString()).toBe('2027-03-14T12:30:00.000Z'); // 6 PM IST
    expect(gameStart({ bookingDate: '2027-03-14', timeSlots: ['soon'] })).toBeNull();

    const at = (iso) => new Date(iso);
    expect(reminderDue(start, 120, at('2027-03-14T10:00:00Z'))).toBe(false); // 2 h 30 before
    expect(reminderDue(start, 120, at('2027-03-14T10:30:00Z'))).toBe(true); // 2 h before
    expect(reminderDue(start, 120, at('2027-03-14T12:30:00Z'))).toBe(false); // started

    expect(istDate(at('2027-03-13T19:00:00Z'))).toBe('2027-03-14'); // 00:30 IST
    expect(startsWhen(start, at('2027-03-14T05:00:00Z'))).toBe('today 6 PM');
    expect(startsWhen(start, at('2027-03-13T05:00:00Z'))).toBe('tomorrow 6 PM');
    expect(startsWhen(start, at('2027-03-10T05:00:00Z'))).toBe('on 2027-03-14');
  });
});

describe('push: coaching, refunds and tournaments', () => {
  const flushAll = () => new Promise((resolve) => setTimeout(resolve, 20));

  it('trial booked: the customer and the coach (found through the coach profile) get a push', async () => {
    const m = await loadPush();
    const { trialNotifications } = await import('#src/modules/coaching/trial-notifications.js');
    state.store.set('coaches/coach1', { uid: 'coachUid', name: 'Coach Kiran' });
    await m.register('custUid', 'customer');
    await m.register('coachUid', 'coach');
    const trial = {
      id: 'trial1',
      coachId: 'coach1',
      userUid: 'custUid',
      coachName: 'Kiran',
      customerName: 'Test User',
      customerPhone: '+919000000001',
      coachPhone: '+919000000009',
      studentName: 'Aarav',
      studentAge: 9,
      skillLevel: 'beginner',
      mode: 'venue',
      venue: { name: 'Test Turf Alpha', address: 'Baner' },
      start: new Date('2027-03-14T12:30:00Z'),
      durationMinutes: 60,
      price: 0,
    };

    await trialNotifications.booked(trial);

    const byToken = Object.fromEntries(state.pushes.map((p) => [p.tokens[0], p]));
    expect(byToken[TOKEN('customer')].notification.title).toBe('Trial booked ✅');
    expect(byToken[TOKEN('customer')].notification.body).toContain('With Coach Kiran');
    expect(byToken[TOKEN('customer')].data).toEqual({
      screen: 'trial',
      trialId: 'trial1',
      type: 'trial_booked_customer',
      notificationId: expect.any(String),
    });
    expect(byToken[TOKEN('coach')].notification.title).toBe('New trial: Aarav');
    expect(byToken[TOKEN('coach')].data.screen).toBe('coach_trial');
    // WhatsApp still goes out as before.
    expect(state.whatsapp.map((w) => w.phone)).toEqual(['+919000000001', '+919000000009']);
  });

  it('plan cancelled: customer and coach; an automatic refund is pushed once per payment', async () => {
    const m = await loadPush();
    const { planNotifications } = await import('#src/modules/coaching/plan-notifications.js');
    const { bookingNotifications } =
      await import('#src/modules/notifications/booking-notifications.js');
    state.store.set('coaches/coach1', { uid: 'coachUid' });
    await m.register('custUid', 'customer');
    await m.register('coachUid', 'coach');
    const enrollment = {
      id: 'enr1',
      coachId: 'coach1',
      userUid: 'custUid',
      coachName: 'Kiran',
      customerName: 'Test User',
      planName: 'Weekday Batting',
      studentName: 'Aarav',
    };

    await planNotifications.cancelled(enrollment, 'Your ₹2,000 is being refunded.');
    const refund = {
      userUid: 'custUid',
      what: 'tournament registration',
      reason: 'the tournament is full',
      amount: 500,
      paymentId: 'pay_T1',
    };
    await bookingNotifications.refunded(refund);
    await bookingNotifications.refunded(refund); // a repeated webhook
    await flushAll();

    expect(state.pushes.map((p) => [p.tokens[0], p.notification.title])).toEqual([
      [TOKEN('customer'), 'Plan cancelled'],
      [TOKEN('coach'), 'Aarav left Weekday Batting'],
      [TOKEN('customer'), 'Refund of ₹500 started'],
    ]);
    expect(state.pushes[2].notification.body).toBe(
      'We could not complete your tournament registration: the tournament is full. The money reaches your account in 5-7 business days.',
    );
  });

  it('tournament registered: the account that registered, or the captain found by phone', async () => {
    const m = await loadPush();
    const { bookingNotifications } =
      await import('#src/modules/notifications/booking-notifications.js');
    state.store.set('users/captainUid', { name: 'Cap', phoneE164: '+919000000005' });
    await m.register('captainUid', 'captain');

    await bookingNotifications.tournamentRegistered({
      captainPhone: '9000000005', // an old registration without userUid
      captainName: 'Cap',
      teamName: 'Test Strikers',
      tournamentName: 'Test Cup',
      amount: 1500,
      paymentId: 'pay_R1',
      tournamentId: 'testTournament1',
      teamId: 'team1',
    });
    await flushAll();

    expect(state.pushes).toHaveLength(1);
    expect(state.pushes[0].notification).toEqual({
      title: 'Test Strikers is registered! 🏆',
      body: 'Test Cup. Fee paid ₹1,500.',
    });
    expect(state.pushes[0].data).toMatchObject({
      screen: 'tournament',
      tournamentId: 'testTournament1',
    });
  });

  it('tournament registered: the turf owner is told once per payment (ownerId, else the turf)', async () => {
    const m = await loadPush();
    const { bookingNotifications } =
      await import('#src/modules/notifications/booking-notifications.js');
    state.store.set('Turfs/turfT1', { name: 'Arena', ownerId: 'ownerUidT1' });
    await m.register('ownerUidT1', 'owner');
    const { inboxService } = await import('#src/modules/notifications/inbox.service.js');
    const record = vi.spyOn(inboxService, 'record');
    state.store.set('users/playerUidT1', { name: 'Cap' });
    await m.register('playerUidT1', 'player');
    const p = {
      captainName: 'Cap',
      teamName: 'Test Strikers',
      tournamentName: 'Test Cup',
      amount: 1500,
      paymentId: 'pay_R2',
      registrationId: 'regT1',
      userUid: 'playerUidT1',
      tournamentId: 'testTournament1',
      teamId: 'team2',
      turfId: 'turfT1', // no ownerId stored: the turf's owner
      registeredTeams: 3,
      maxTeams: 8,
    };

    await bookingNotifications.tournamentRegistered(p);
    await bookingNotifications.tournamentRegistered(p); // the webhook after /verify
    await flushAll();

    const owner = state.pushes.filter((x) => x.tokens[0] === TOKEN('owner'));
    expect(owner).toHaveLength(1);
    expect(owner[0].notification).toEqual({
      title: 'New team for Test Cup',
      body: 'Test Strikers (captain Cap) registered and paid ₹1,500. 3/8 teams.',
    });
    expect(owner[0].data).toMatchObject({
      type: 'owner_tournament_registration',
      screen: 'owner_tournament',
      tournamentId: 'testTournament1',
      teamId: 'team2',
    });

    // Recorded in the owner's in-app list (GET /api/notifications) for the owner app.
    expect(record).toHaveBeenCalledWith(
      'ownerUidT1',
      expect.objectContaining({ role: 'owner', event: 'owner_tournament_registration' }),
      expect.anything(),
    );
    record.mockRestore();

    // Two separate documents, one per recipient, each written once (deterministic ids).
    const inbox = [...state.store.keys()].filter((k) => k.startsWith('notificationInbox/'));
    expect(inbox.sort()).toEqual([
      'notificationInbox/ownerUidT1',
      'notificationInbox/ownerUidT1/items/tournament_reg:regT1:turf_owner:ownerUidT1',
      'notificationInbox/playerUidT1',
      'notificationInbox/playerUidT1/items/tournament_reg:regT1:user:playerUidT1',
    ]);
    expect(
      state.store.get(
        'notificationInbox/ownerUidT1/items/tournament_reg:regT1:turf_owner:ownerUidT1',
      ),
    ).toMatchObject({
      recipientId: 'ownerUidT1',
      recipientRole: 'owner',
      type: 'owner_tournament_registration',
      isRead: false,
      pushStatus: 'sent',
    });
    expect(
      state.store.get('notificationInbox/playerUidT1/items/tournament_reg:regT1:user:playerUidT1'),
    ).toMatchObject({ recipientId: 'playerUidT1', recipientRole: 'user', pushStatus: 'sent' });

    // A tournament linked to no turf has no owner to tell (and nothing breaks).
    await expect(
      bookingNotifications.tournamentOwnerNotified({ ...p, turfId: null, paymentId: 'pay_R3' }),
    ).resolves.toEqual([]);
  });
});
