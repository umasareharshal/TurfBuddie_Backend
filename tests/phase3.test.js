import { describe, expect, it } from 'vitest';

import { inferSlotDate } from '#src/modules/bookings/booking-date.js';
import { turfFormBody } from '#src/modules/turfs/turfs.schema.js';

describe('inferSlotDate (play date of a booking; monthSlot has no year)', () => {
  const iso = (d) => d?.toISOString().slice(0, 10) ?? null;

  it('uses the year the booking was made', () => {
    expect(iso(inferSlotDate('23 May', new Date('2026-05-20T10:00:00Z')))).toBe('2026-05-23');
  });

  it('moves slots booked in December for January into the next year', () => {
    expect(iso(inferSlotDate('5 Jan', new Date('2025-12-28T10:00:00Z')))).toBe('2026-01-05');
  });

  it('keeps recently passed slots in the same year', () => {
    expect(iso(inferSlotDate('2 Mar', new Date('2026-03-10T10:00:00Z')))).toBe('2026-03-02');
  });

  it('returns null for values without a day or month', () => {
    expect(inferSlotDate('Jun', new Date())).toBeNull();
    expect(inferSlotDate('12 Foo', new Date())).toBeNull();
  });
});

describe('turfFormBody (admin multipart turf form)', () => {
  const base = { name: ' Test Turf ', address: 'Road 1', price: '800' };

  it('applies the old defaults', () => {
    expect(turfFormBody.parse(base)).toEqual({
      name: 'Test Turf',
      address: 'Road 1',
      coordinates: '',
      price: 800,
      sport: [],
      formats: [],
      amenities: [],
      availability: 'Open Now',
      active: true,
      rating: 0,
    });
  });

  it('turns single and repeated fields into lists and reads booleans like the old route', () => {
    const parsed = turfFormBody.parse({
      ...base,
      sport: ['Cricket', 'Football', ''],
      formats: '5v5',
      active: 'false',
      rating: '4.5',
      city: '',
      ownerId: '',
    });
    expect(parsed).toMatchObject({
      sport: ['Cricket', 'Football'],
      formats: ['5v5'],
      active: false,
      rating: 4.5,
    });
    expect(parsed.city).toBeUndefined();
    expect(parsed.ownerId).toBeUndefined();
  });

  it('rejects missing names and invalid prices or ratings', () => {
    expect(turfFormBody.safeParse({ ...base, name: '' }).success).toBe(false);
    expect(turfFormBody.safeParse({ ...base, price: 'abc' }).success).toBe(false);
    expect(turfFormBody.safeParse({ ...base, price: '0' }).success).toBe(false);
    expect(turfFormBody.safeParse({ ...base, rating: '7' }).success).toBe(false);
  });
});
