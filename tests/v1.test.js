import { describe, expect, it } from 'vitest';

import {
  generateApiKey,
  hashApiKey,
  hexDigestsEqual,
  maskKey,
  stringsEqual,
} from '#src/modules/v1/v1-keys.js';
import {
  V1_SLOTS,
  bookingMatchesSlot,
  dateLabel,
  findSlotById,
  findSlotByTime,
  todayInIndia,
} from '#src/modules/v1/v1-slots.js';

describe('v1 slot grid', () => {
  it('has 15 one-hour slots from 6 AM to 9 PM with web-app labels', () => {
    expect(V1_SLOTS).toHaveLength(15);
    expect(V1_SLOTS[0]).toMatchObject({
      id: 1,
      time: '6 AM',
      label: '6 AM - 7 AM',
      start: '06:00',
      end: '07:00',
    });
    expect(V1_SLOTS[6]).toMatchObject({ time: '12 PM', label: '12 PM - 1 PM' });
    expect(V1_SLOTS[14]).toMatchObject({
      id: 15,
      time: '8 PM',
      label: '8 PM - 9 PM',
      end: '21:00',
    });
  });

  it('finds slots by id and by either label format', () => {
    expect(findSlotById('4').time).toBe('9 AM');
    expect(findSlotById(16)).toBeNull();
    expect(findSlotByTime('9 am').id).toBe(4);
    expect(findSlotByTime('9 AM  -  10 AM').id).toBe(4);
    expect(findSlotByTime('5 AM')).toBeNull();
  });

  it('matches bookings stored with the full or the short label', () => {
    const slot = findSlotById(4);
    expect(bookingMatchesSlot({ timeSlot: '9 AM - 10 AM' }, slot)).toBe(true);
    expect(bookingMatchesSlot({ timeSlot: '9 AM' }, slot)).toBe(true);
    expect(bookingMatchesSlot({ timeSlot: '10 AM - 11 AM' }, slot)).toBe(false);
  });
});

describe('v1 dates in India time', () => {
  it('uses the Indian date, which is ahead of UTC after 18:30 UTC', () => {
    expect(todayInIndia(new Date('2026-05-23T18:00:00Z'))).toBe('2026-05-23');
    expect(todayInIndia(new Date('2026-05-23T19:00:00Z'))).toBe('2026-05-24');
  });

  it('labels dates like the old API', () => {
    const now = new Date('2026-05-23T06:00:00Z');
    expect(dateLabel('2026-05-23', now)).toBe('Today, 23 May');
    expect(dateLabel('2026-05-24', now)).toBe('Sun, 24 May');
  });
});

describe('v1 API keys', () => {
  it('generates prefixed 256-bit keys and stores only their hash', () => {
    const key = generateApiKey();
    expect(key).toMatch(/^tb_v1_[A-Za-z0-9_-]{43}$/);
    expect(hashApiKey(key)).toMatch(/^[0-9a-f]{64}$/);
    expect(generateApiKey()).not.toBe(key);
    expect(maskKey(key)).not.toContain(key.slice(9, 30));
  });

  it('compares in constant time', () => {
    const key = generateApiKey();
    expect(hexDigestsEqual(hashApiKey(key), hashApiKey(key))).toBe(true);
    expect(hexDigestsEqual(hashApiKey(key), hashApiKey(`${key}x`))).toBe(false);
    expect(stringsEqual('abc', 'abc')).toBe(true);
    expect(stringsEqual('abc', 'abcd')).toBe(false);
  });
});
