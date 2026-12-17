import { Timestamp } from 'firebase-admin/firestore';
import { describe, expect, it } from 'vitest';

import { toDate, toIsoString } from '#src/core/db/dates.js';
import {
  firstPresent,
  toArray,
  toLowerOrNull,
  toNumberOrNull,
  toStringOrNull,
} from '#src/core/db/values.js';

const ISO = '2026-05-23T09:30:00.000Z';
const MS = Date.parse(ISO);

describe('toDate (every date format found in production)', () => {
  it.each([
    ['Firestore Timestamp', Timestamp.fromMillis(MS)],
    ['serialized Timestamp {_seconds}', { _seconds: MS / 1000, _nanoseconds: 0 }],
    ['serialized Timestamp {seconds}', { seconds: MS / 1000, nanoseconds: 0 }],
    ['ISO string', ISO],
    ['"YYYY-MM-DD HH:MM:SS" string (UTC)', '2026-05-23 09:30:00'],
    ['epoch milliseconds', MS],
    ['epoch seconds', MS / 1000],
    ['numeric string of millis', String(MS)],
    ['Date', new Date(MS)],
  ])('reads %s', (_label, value) => {
    expect(toIsoString(value)).toBe(ISO);
  });

  it.each([null, undefined, '', 'not a date', {}, [], Number.NaN])('returns null for %j', (v) => {
    expect(toDate(v)).toBeNull();
  });
});

describe('value converters', () => {
  it('converts numbers and numeric strings, rejects the rest', () => {
    expect(toNumberOrNull(800)).toBe(800);
    expect(toNumberOrNull('600')).toBe(600);
    expect(toNumberOrNull(' 12.5 ')).toBe(12.5);
    expect(toNumberOrNull('12a')).toBeNull();
    expect(toNumberOrNull(Number.POSITIVE_INFINITY)).toBeNull();
  });

  it('lower-cases statuses and stringifies numbers', () => {
    expect(toLowerOrNull(' Confirmed ')).toBe('confirmed');
    expect(toStringOrNull(23)).toBe('23');
    expect(toStringOrNull({})).toBeNull();
  });

  it('picks the first present value and turns maps into arrays', () => {
    expect(firstPresent(null, '', undefined, 'x', 'y')).toBe('x');
    expect(firstPresent(null, undefined)).toBeNull();
    expect(toArray({ a: 1, b: 2 })).toEqual([1, 2]);
    expect(toArray(undefined)).toEqual([]);
  });
});
