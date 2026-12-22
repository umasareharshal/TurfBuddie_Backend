/**
 * Phase 2 auth endpoints against DEV Firestore, following whatsapp-otp-login-use-cases.md.
 * Firebase Authentication is an in-memory fake (no real accounts are created) and HelloTick is
 * mocked (no WhatsApp messages are sent). All Firestore documents use fake `testAuth...` /
 * `testOtpUid...` ids and are deleted afterwards.
 */
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => {
  process.env.OTP_DELIVERY = 'whatsapp'; // exercise the real delivery path (HelloTick mocked)
  process.env.HELLOTICK_API_KEY = 'test-hellotick-key';
  process.env.HELLOTICK_OTP_TEMPLATE_NAME = 'turfbuddie_login_otp';

  const accounts = new Map();
  let counter = 0;
  const authError = (code) => Object.assign(new Error(code), { code });
  const phoneOwner = (phone, exceptUid) =>
    [...accounts.values()].find((a) => a.phoneNumber === phone && a.uid !== exceptUid);

  const fakeAuth = {
    async verifyIdToken(token) {
      const match = /^test:(admin|owner|user):([^:]+)(?::(\+\d+))?$/.exec(token);
      if (!match) throw authError('auth/argument-error');
      const [, role, uid, phone] = match;
      return {
        uid,
        ...(role === 'admin' && { admin: true }),
        ...(role === 'owner' && { role: 'owner' }),
        ...(phone && { phone_number: phone }),
      };
    },
    async getUser(uid) {
      if (!accounts.has(uid)) throw authError('auth/user-not-found');
      return { ...accounts.get(uid) };
    },
    async getUserByPhoneNumber(phone) {
      const account = phoneOwner(phone);
      if (!account) throw authError('auth/user-not-found');
      return { ...account };
    },
    async createUser({ uid, phoneNumber, displayName }) {
      if (phoneNumber && phoneOwner(phoneNumber))
        throw authError('auth/phone-number-already-exists');
      counter += 1;
      const id = uid ?? `testOtpUid${String(counter).padStart(14, '0')}`;
      accounts.set(id, { uid: id, phoneNumber, displayName, emailVerified: false });
      return { ...accounts.get(id) };
    },
    async updateUser(uid, updates) {
      if (updates.phoneNumber && phoneOwner(updates.phoneNumber, uid)) {
        throw authError('auth/phone-number-already-exists');
      }
      Object.assign(accounts.get(uid), updates);
      return { ...accounts.get(uid) };
    },
    createCustomToken: async (uid) => `custom-token:${uid}`,
    async setCustomUserClaims(uid, claims) {
      accounts.get(uid).customClaims = claims;
    },
  };
  return { accounts, fakeAuth, sent: [], failDelivery: false };
});

vi.mock('#src/infrastructure/firebase.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getAdminAuth: () => state.fakeAuth,
}));

vi.mock('#src/infrastructure/hellotick.js', () => ({
  hellotick: {
    async sendTemplate(payload) {
      if (state.failDelivery) throw new Error('HelloTick is down');
      state.sent.push(payload);
    },
  },
}));

const { createApp } = await import('#src/app.js');
const { COLLECTIONS, collection } = await import('#src/infrastructure/collections.js');
const { otpRepository } = await import('#src/modules/auth/otp.repository.js');

const app = createApp();

const PHONE = {
  NEW: '+919000000101',
  EXISTING: '+919000000102',
  OWNER: '+919000000103',
  DUPLICATE: '+919000000104',
  FIREBASE_ONLY: '+919000000105',
  UNVERIFIED_EMAIL: '+919000000106',
  SMS_LOGIN: '+919000000107',
  LINKED_ELSEWHERE: '+919000000108',
  ATTEMPTS: '+919000000109',
  DEACTIVATED: '+919000000110',
  DISABLED_ONLY: '+919000000111',
};
const UID = {
  EXISTING: 'testAuthUidExisting000001',
  OWNER: 'testAuthOwnerUid00000001',
  DUP_1: 'testAuthUidDuplicate00001',
  DUP_2: 'testAuthUidDuplicate00002',
  FIREBASE_ONLY: 'testAuthUidFirebaseOnly01',
  UNVERIFIED: 'testAuthUidUnverified0001',
  LINKED: 'testAuthUidLinked00000001',
  OTHER: 'testAuthUidOther000000001',
  SMS: 'testAuthUidSmsLogin000001',
  NO_PROFILE: 'testAuthUidNoProfile00001',
  DEACTIVATED: 'testAuthUidDeactivated001',
  DISABLED_ONLY: 'testAuthUidDisabledOnly01',
};

const users = () => collection(COLLECTIONS.USERS);
const testUids = () => [...new Set([...Object.values(UID), ...state.accounts.keys()])];

async function cleanup() {
  const uids = testUids();
  await Promise.all(
    uids.flatMap((uid) => [
      users().doc(uid).delete(),
      collection(COLLECTIONS.LOYALTY_POINTS).doc(uid).delete(),
      collection(COLLECTIONS.OWNERS).doc(uid).delete(),
    ]),
  );
  for (let i = 0; i < uids.length; i += 30) {
    const history = await collection(COLLECTIONS.LOYALTY_HISTORY)
      .where('userId', 'in', uids.slice(i, i + 30))
      .get();
    await Promise.all(history.docs.map((d) => d.ref.delete()));
  }
  await Promise.all(Object.values(PHONE).map((p) => otpRepository.delete(p)));
}

const sendOtp = (phone) => request(app).post('/api/auth/whatsapp/send-otp').send({ phone });
const verifyOtp = (body) => request(app).post('/api/auth/whatsapp/verify-otp').send(body);
const lastCode = (phone) =>
  state.sent.findLast((p) => p.phone === phone).template.components[0].parameters[0].text;

/** Sends a fresh code and returns it (clears any earlier code first). */
async function freshCode(phone) {
  await otpRepository.delete(phone);
  const res = await sendOtp(phone);
  expect(res.status).toBe(200);
  return lastCode(phone);
}

beforeAll(async () => {
  await cleanup();
  const { accounts } = state;
  // V2: email user with this number in `mobile`
  await users().doc(UID.EXISTING).set({
    uid: UID.EXISTING,
    name: 'Test Existing',
    email: 'existing@example.com',
    mobile: '9000000102',
    emailVerified: true,
  });
  accounts.set(UID.EXISTING, {
    uid: UID.EXISTING,
    email: 'existing@example.com',
    emailVerified: true,
  });
  // V5: owner
  await collection(COLLECTIONS.OWNERS).doc(UID.OWNER).set({
    uid: UID.OWNER,
    name: 'Test Auth Owner',
    email: 'auth.owner@example.com',
    phone: '+91 9000000103',
  });
  accounts.set(UID.OWNER, { uid: UID.OWNER, email: 'auth.owner@example.com', emailVerified: true });
  // V7: two profiles with the same number
  await users().doc(UID.DUP_1).set({ uid: UID.DUP_1, name: 'Dup One', mobile: '9000000104' });
  await users().doc(UID.DUP_2).set({ uid: UID.DUP_2, name: 'Dup Two', mobile: '+919000000104' });
  // V9: Firebase account with this phone, no profile yet
  accounts.set(UID.FIREBASE_ONLY, {
    uid: UID.FIREBASE_ONLY,
    phoneNumber: PHONE.FIREBASE_ONLY,
    emailVerified: false,
  });
  // V4: email not verified
  await users().doc(UID.UNVERIFIED).set({
    uid: UID.UNVERIFIED,
    name: 'Unverified',
    email: 'unverified@example.com',
    mobile: '9000000106',
  });
  accounts.set(UID.UNVERIFIED, {
    uid: UID.UNVERIFIED,
    email: 'unverified@example.com',
    emailVerified: false,
  });
  // V8: profile matches, but another Firebase account already owns the number
  await users().doc(UID.LINKED).set({
    uid: UID.LINKED,
    name: 'Linked',
    email: 'linked@example.com',
    mobile: '9000000108',
    emailVerified: true,
  });
  accounts.set(UID.LINKED, { uid: UID.LINKED, email: 'linked@example.com', emailVerified: true });
  accounts.set(UID.OTHER, {
    uid: UID.OTHER,
    phoneNumber: PHONE.LINKED_ELSEWHERE,
    emailVerified: true,
  });
  // V15: profile deactivated after an account deletion request (Firebase account disabled)
  await users().doc(UID.DEACTIVATED).set({
    uid: UID.DEACTIVATED,
    name: 'Deactivated',
    phoneE164: PHONE.DEACTIVATED,
    emailVerified: true,
    accountStatus: 'deactivated',
  });
  accounts.set(UID.DEACTIVATED, {
    uid: UID.DEACTIVATED,
    phoneNumber: PHONE.DEACTIVATED,
    emailVerified: true,
    disabled: true,
  });
  // V16: disabled Firebase account owning the number, no profile
  accounts.set(UID.DISABLED_ONLY, {
    uid: UID.DISABLED_ONLY,
    phoneNumber: PHONE.DISABLED_ONLY,
    emailVerified: true,
    disabled: true,
  });
});

afterAll(cleanup);

beforeEach(() => {
  state.failDelivery = false;
});

describe('POST /api/auth/whatsapp/send-otp', () => {
  it('S1: sends a 6-digit code through the WhatsApp template and stores only its hash', async () => {
    const res = await sendOtp('90000 00101');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, expiresInSeconds: 300, resendAfterSeconds: 60 });

    const sent = state.sent.at(-1);
    expect(sent).toMatchObject({
      phone: PHONE.NEW,
      template: { name: 'turfbuddie_login_otp', language: { code: 'en' } },
    });
    expect(sent.template.components.map((c) => c.type)).toEqual(['body', 'button']);

    const code = lastCode(PHONE.NEW);
    expect(code).toMatch(/^\d{6}$/);
    const record = await otpRepository.find(PHONE.NEW);
    expect(record).toMatchObject({ attempts: 0, sendCount: 1 });
    expect(JSON.stringify(record)).not.toContain(code);
  });

  it('S2: rejects invalid numbers', async () => {
    for (const phone of ['12345', '5123456789', undefined]) {
      const res = await sendOtp(phone);
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error: 'Enter a valid 10-digit Indian mobile number.' });
    }
  });

  it('S3: enforces the 60-second resend cooldown', async () => {
    const res = await sendOtp(PHONE.NEW);
    expect(res.status).toBe(429);
    expect(res.body.error).toBe('Too many requests. Please try again shortly.');
    expect(res.body.retryAfterSeconds).toBeGreaterThan(0);
    expect(res.body.retryAfterSeconds).toBeLessThanOrEqual(60);
    expect(res.headers['retry-after']).toBe(String(res.body.retryAfterSeconds));
  });

  it('S6: answers 502 when WhatsApp delivery fails and does not count the send', async () => {
    await otpRepository.delete(PHONE.ATTEMPTS);
    state.failDelivery = true;
    const res = await sendOtp(PHONE.ATTEMPTS);
    expect(res.status).toBe(502);
    expect(res.body).toEqual({ error: 'Could not send the WhatsApp message. Please try again.' });
    expect(await otpRepository.find(PHONE.ATTEMPTS)).toBeNull();
  });
});

describe('POST /api/auth/whatsapp/verify-otp', () => {
  let newUid;

  it('V1: creates a phone-only account, profile and 25 welcome points', async () => {
    const res = await verifyOtp({ phone: PHONE.NEW, code: lastCode(PHONE.NEW), name: 'Priya' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true, isNewUser: true });
    newUid = res.body.customToken.replace('custom-token:', '');

    const profile = (await users().doc(newUid).get()).data();
    expect(profile).toMatchObject({
      name: 'Priya',
      email: '',
      emailVerified: true,
      role: 'user',
      mobile: '9000000101',
      phoneE164: PHONE.NEW,
    });
    expect(profile.referralCode).toMatch(/^[A-Z2-9]{8}$/);
    expect((await collection(COLLECTIONS.LOYALTY_POINTS).doc(newUid).get()).data()).toEqual({
      balance: 25,
    });
    expect(state.accounts.get(newUid)).toMatchObject({
      phoneNumber: PHONE.NEW,
      emailVerified: true,
    });
  });

  it('V12: the same code cannot be used twice', async () => {
    const res = await verifyOtp({ phone: PHONE.NEW, code: lastCode(PHONE.NEW) });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({
      error: 'No code was requested for this number. Request a new one.',
    });
  });

  it('V3: a returning WhatsApp user gets the same account', async () => {
    const res = await verifyOtp({ phone: PHONE.NEW, code: await freshCode(PHONE.NEW) });
    expect(res.body).toEqual({
      success: true,
      customToken: `custom-token:${newUid}`,
      isNewUser: false,
    });
  });

  it('V2: an existing email user is matched through `mobile` and keeps their account', async () => {
    const res = await verifyOtp({
      phone: PHONE.EXISTING,
      code: await freshCode(PHONE.EXISTING),
      name: 'Ignored',
    });
    expect(res.body).toMatchObject({
      customToken: `custom-token:${UID.EXISTING}`,
      isNewUser: false,
    });
    const profile = (await users().doc(UID.EXISTING).get()).data();
    expect(profile).toMatchObject({ name: 'Test Existing', phoneE164: PHONE.EXISTING });
    expect(state.accounts.get(UID.EXISTING).phoneNumber).toBe(PHONE.EXISTING);
  });

  it('V9: a Firebase account that already owns the number gets a profile', async () => {
    const res = await verifyOtp({
      phone: PHONE.FIREBASE_ONLY,
      code: await freshCode(PHONE.FIREBASE_ONLY),
    });
    expect(res.body).toMatchObject({
      customToken: `custom-token:${UID.FIREBASE_ONLY}`,
      isNewUser: true,
    });
    expect((await users().doc(UID.FIREBASE_ONLY).get()).data().name).toBe('Player');
  });

  it.each([
    [
      'V4',
      'UNVERIFIED_EMAIL',
      403,
      'Please verify your email first (check your inbox), then log in.',
    ],
    ['V5', 'OWNER', 403, 'Owner accounts must log in with email.'],
    [
      'V7',
      'DUPLICATE',
      409,
      'More than one account uses this number. Please log in with your email.',
    ],
    [
      'V8',
      'LINKED_ELSEWHERE',
      409,
      'This number is linked to another account. Please log in with your email.',
    ],
    ['V15', 'DEACTIVATED', 403, 'This account has been deactivated. Contact support for help.'],
    ['V16', 'DISABLED_ONLY', 403, 'This account has been deactivated. Contact support for help.'],
  ])('%s: refuses %s', async (_case, key, status, error) => {
    const accountsBefore = state.accounts.size;
    const res = await verifyOtp({ phone: PHONE[key], code: await freshCode(PHONE[key]) });
    expect(res.status).toBe(status);
    expect(res.body).toEqual({ error });
    if (key === 'OWNER') expect(state.accounts.size).toBe(accountsBefore); // no account created
  });

  it('V10: wrong codes count down, the 5th deletes the code', async () => {
    const code = await freshCode(PHONE.ATTEMPTS);
    const wrong = code === '000000' ? '111111' : '000000';
    for (let i = 1; i <= 4; i += 1) {
      const res = await verifyOtp({ phone: PHONE.ATTEMPTS, code: wrong });
      expect(res.body).toEqual({ error: 'Incorrect code. Please try again.' });
    }
    const fifth = await verifyOtp({ phone: PHONE.ATTEMPTS, code: wrong });
    expect(fifth.body).toEqual({ error: 'Too many wrong attempts. Request a new code.' });
    const afterwards = await verifyOtp({ phone: PHONE.ATTEMPTS, code });
    expect(afterwards.body.error).toBe('No code was requested for this number. Request a new one.');
  });

  it('V11: expired codes are refused', async () => {
    const code = await freshCode(PHONE.ATTEMPTS);
    const record = await otpRepository.find(PHONE.ATTEMPTS);
    await otpRepository.save(PHONE.ATTEMPTS, { ...record, expiresAt: Date.now() - 1000 });
    const res = await verifyOtp({ phone: PHONE.ATTEMPTS, code });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'This code has expired. Request a new one.' });
  });

  it('V14: rejects bad input', async () => {
    expect((await verifyOtp({ phone: PHONE.NEW, code: '12ab' })).body).toEqual({
      error: 'Enter the 6-digit code.',
    });
    expect((await verifyOtp({ phone: 'abc', code: '123456' })).body).toEqual({
      error: 'Enter a valid 10-digit Indian mobile number.',
    });
  });
});

describe('GET /api/auth/me', () => {
  const me = (token) => request(app).get('/api/auth/me').set('Authorization', `Bearer ${token}`);

  it('requires a token', async () => {
    expect((await request(app).get('/api/auth/me')).status).toBe(401);
  });

  it('returns a player with their profile', async () => {
    const res = await me(`test:user:${UID.EXISTING}`);
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      uid: UID.EXISTING,
      role: 'user',
      needsProfile: false,
      profile: { name: 'Test Existing' },
    });
  });

  it('asks for a profile when there is none', async () => {
    const res = await me(`test:user:${UID.NO_PROFILE}`);
    expect(res.body.data).toMatchObject({ role: 'user', profile: null, needsProfile: true });
  });

  it('recognises an owner without the claim, sets the claim and asks for a token refresh', async () => {
    const res = await me(`test:user:${UID.OWNER}`);
    expect(res.body.data).toMatchObject({
      role: 'owner',
      claimsRefreshRequired: true,
      profile: { name: 'Test Auth Owner' },
    });
    expect(state.accounts.get(UID.OWNER).customClaims).toEqual({ role: 'owner' });

    const withClaim = await me(`test:owner:${UID.OWNER}`);
    expect(withClaim.body.data.claimsRefreshRequired).toBe(false);
  });

  it('returns admins as admin', async () => {
    const res = await me('test:admin:testAdminUid000000000001');
    expect(res.body.data).toMatchObject({ role: 'admin', isAdmin: true, needsProfile: false });
  });
});

describe('POST /api/auth/profile (after Firebase SMS login)', () => {
  const create = (token, body) =>
    request(app).post('/api/auth/profile').set('Authorization', `Bearer ${token}`).send(body);
  const smsToken = `test:user:${UID.SMS}:${PHONE.SMS_LOGIN}`;

  it('creates the profile with the verified phone and welcome points', async () => {
    const res = await create(smsToken, { name: 'Rahul', city: 'Nagpur' });
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({
      created: true,
      profile: {
        id: UID.SMS,
        name: 'Rahul',
        city: 'Nagpur',
        phoneE164: PHONE.SMS_LOGIN,
        mobile: '9000000107',
        emailVerified: true,
      },
    });
    expect((await collection(COLLECTIONS.LOYALTY_POINTS).doc(UID.SMS).get()).data()).toEqual({
      balance: 25,
    });
  });

  it('is safe to call again', async () => {
    const res = await create(smsToken, { name: 'Someone Else' });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ created: false, profile: { name: 'Rahul' } });
  });

  it('refuses a number that belongs to another profile', async () => {
    const res = await create(`test:user:testAuthUidSecondSms00001:${PHONE.EXISTING}`, {
      name: 'X',
    });
    expect(res.status).toBe(409);
  });

  it('refuses owners and invalid bodies, requires a token', async () => {
    expect((await create(`test:user:${UID.OWNER}`, { name: 'X' })).status).toBe(403);
    const invalid = await create(smsToken, { name: '' });
    expect(invalid.status).toBe(400);
    expect(invalid.body.error.code).toBe('VALIDATION_ERROR');
    expect((await request(app).post('/api/auth/profile').send({ name: 'X' })).status).toBe(401);
  });
});
