import { describe, expect, it } from 'vitest';

import { toEntity, toLegacyJson } from '#src/core/db/entity.js';
import { normalizeAdmin } from '#src/modules/admins/admins.repository.js';
import { normalizeOwner, ownerWriteSchema } from '#src/modules/owners/owner.model.js';
import {
  normalizePendingRegistration,
  normalizeTeam,
} from '#src/modules/tournaments/tournament.model.js';
import { normalizeTurf } from '#src/modules/turfs/turf.model.js';
import { normalizeUser } from '#src/modules/users/user.model.js';
import { lastTenDigits, phoneVariants, toE164India } from '#src/modules/users/phone.js';

import {
  FAKE,
  buildAdmin,
  buildLegacyOwner,
  buildLegacyTurf,
  buildLegacyUser,
  buildOwner,
  buildPendingRegistration,
  buildTeam,
  buildTurf,
  buildUser,
} from '../fixtures/firestore-fixtures.js';

describe('entities', () => {
  it('expose normalized fields and keep the raw document for legacy responses', () => {
    const raw = buildLegacyTurf();
    const turf = toEntity('t1', raw, normalizeTurf);
    expect(turf.id).toBe('t1');
    expect(turf.price).toBe(600);
    expect(toLegacyJson(turf)).toEqual({ id: 't1', ...raw });
    expect(Object.keys(turf)).not.toContain('raw');
  });
});

describe('turf model', () => {
  it('normalizes current turfs and hides bookings and secrets', () => {
    const turf = normalizeTurf({ ...buildTurf(), hellotickApiKey: 'secret' });
    expect(turf.location).toEqual({ lat: 21.1458, lng: 79.0882 });
    expect(turf.bookingCount).toBe(6);
    expect(turf).not.toHaveProperty('timeSlots');
    expect(turf).not.toHaveProperty('hellotickApiKey');
  });

  it('fills missing fields of legacy turfs with null / []', () => {
    const turf = normalizeTurf(buildLegacyTurf());
    expect(turf.price).toBe(600);
    expect(turf.ownerId).toBeNull();
    expect(turf.sport).toEqual([]);
    expect(turf.bookingCount).toBe(0);
  });
});

describe('user and owner models', () => {
  it('picks the phone from whichever field holds it', () => {
    expect(normalizeUser(buildUser()).phone).toBe(FAKE.PHONE);
    const legacy = normalizeUser(buildLegacyUser());
    expect(legacy.phone).toBe(FAKE.PHONE_2);
    expect(legacy.name).toBe('Legacy Test User');
    expect(legacy.fcmTokens).toEqual(['fake-fcm-token-1', 'fake-fcm-token-2']);
    expect(legacy.city).toBeNull();
  });

  it('merges legacy turf links and never exposes passwords', () => {
    const owner = normalizeOwner({ ...buildLegacyOwner(), password: 'x', confirmPassword: 'x' });
    expect(owner.phone).toBe(FAKE.PHONE_2);
    expect(owner.legacyTurfIds).toEqual([FAKE.LEGACY_TURF_ID]);
    expect(owner).not.toHaveProperty('password');
    expect(owner).not.toHaveProperty('confirmPassword');
    expect(normalizeOwner(buildOwner()).legacyTurfIds).toEqual([]);
  });

  it('refuses to write password fields to owners', () => {
    const owner = { uid: 'u', name: 'Owner', email: 'Owner@Example.com' };
    expect(ownerWriteSchema.parse(owner).email).toBe('owner@example.com');
    expect(ownerWriteSchema.safeParse({ ...owner, password: 'secret' }).success).toBe(false);
  });

  it('reads admin dates stored as epoch millis', () => {
    expect(normalizeAdmin(buildAdmin()).createdAt.toISOString()).toBe('2025-08-22T00:06:57.138Z');
  });
});

describe('phone helpers', () => {
  it('handle the stored phone formats', () => {
    expect(lastTenDigits('+91 98765 43210')).toBe('9876543210');
    expect(toE164India('09876543210')).toBe('+919876543210');
    expect(toE164India('12345')).toBeNull();
    expect(phoneVariants('+919876543210')).toContain('+91 9876543210');
  });
});

describe('tournament models', () => {
  it('reads players stored as {phone}, {Phone} or plain strings', () => {
    // Legacy capitalised `Phone`, stored empty -> null (empty strings mean "no phone").
    expect(normalizeTeam(buildTeam()).players[2]).toEqual({ name: 'Test Player 3', phone: null });
    expect(normalizeTeam(buildTeam()).players[0].phone).toBe(FAKE.PHONE);
    expect(normalizePendingRegistration(buildPendingRegistration()).players).toEqual([
      { name: 'Test Player A', phone: null },
      { name: 'Test Player B', phone: FAKE.PHONE_2 },
    ]);
  });
});
