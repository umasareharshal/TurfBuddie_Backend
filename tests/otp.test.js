import { describe, expect, it } from 'vitest';

import { generateOtp, hashOtp, hashesMatch, otpDocId } from '#src/modules/auth/otp.js';
import { generateReferralCode } from '#src/modules/auth/profile.service.js';
import { maskPhone, toIndianMobileE164 } from '#src/modules/users/phone.js';

describe('toIndianMobileE164 (login input)', () => {
  it.each([
    ['9876543210', '+919876543210'],
    ['+91 98765 43210', '+919876543210'],
    ['919876543210', '+919876543210'],
    ['+919876543210', '+919876543210'],
    ['  6123456789 ', '+916123456789'],
  ])('accepts %s', (input, expected) => {
    expect(toIndianMobileE164(input)).toBe(expected);
  });

  it.each(['5123456789', '12345', '+14155550100', '98765432100', '', null, 9876543210])(
    'rejects %j',
    (input) => {
      expect(toIndianMobileE164(input)).toBeNull();
    },
  );

  it('masks numbers for logs', () => {
    expect(maskPhone('+919876543210')).toBe('+91******3210');
  });
});

describe('OTP helpers (same format as the Next.js routes)', () => {
  it('generates 6-digit codes', () => {
    for (let i = 0; i < 50; i += 1) expect(generateOtp()).toMatch(/^\d{6}$/);
  });

  it('binds the hash to the phone and compares in constant time', () => {
    const hash = hashOtp('+919876543210', '123456');
    expect(hashesMatch(hash, hashOtp('+919876543210', '123456'))).toBe(true);
    expect(hashesMatch(hash, hashOtp('+919876543210', '123457'))).toBe(false);
    expect(hashesMatch(hash, hashOtp('+919876543211', '123456'))).toBe(false);
    expect(hashesMatch(hash, '')).toBe(false);
  });

  it('uses sha256(phone) as document id, never the number itself', () => {
    expect(otpDocId('+919876543210')).toMatch(/^[0-9a-f]{64}$/);
    expect(otpDocId('+919876543210')).not.toContain('9876543210');
  });

  it('generates upper-case referral codes without ambiguous characters', () => {
    expect(generateReferralCode()).toMatch(/^[A-HJ-NP-Z2-9]{8}$/);
  });
});
