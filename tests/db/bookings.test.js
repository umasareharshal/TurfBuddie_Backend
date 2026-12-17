import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import { describe, expect, it } from 'vitest';

import { isOnSlotDate, parseMonthSlot, toSlotDate } from '#src/modules/bookings/booking-date.js';
import {
  bookingWriteSchema,
  isBlocking,
  normalizeBooking,
} from '#src/modules/bookings/booking.model.js';

import {
  FAKE,
  cancelledBooking,
  legacyBooking,
  offlineBooking,
  onlineBooking,
  whatsappBlockedSlot,
} from '../fixtures/firestore-fixtures.js';

describe('booking dates', () => {
  it('builds monthSlot / daySlot in UTC, like the existing write paths', () => {
    expect(toSlotDate('2026-05-23')).toEqual({
      day: 23,
      month: 'May',
      monthSlot: '23 May',
      daySlot: 'Saturday',
    });
    expect(toSlotDate('2026-05-23T23:30:00Z')?.monthSlot).toBe('23 May');
    expect(toSlotDate('nonsense')).toBeNull();
  });

  it('parses stored monthSlot values and ignores ones without a day', () => {
    expect(parseMonthSlot('23 May')).toEqual({ day: 23, month: 'May' });
    expect(parseMonthSlot(' 7  jun ')).toEqual({ day: 7, month: 'jun' });
    expect(parseMonthSlot('Jun')).toBeNull();
    expect(parseMonthSlot(undefined)).toBeNull();
  });

  it('matches a date case-insensitively', () => {
    const date = toSlotDate('2026-06-07');
    expect(isOnSlotDate('7 Jun', date)).toBe(true);
    expect(isOnSlotDate('7 jun', date)).toBe(true);
    expect(isOnSlotDate('8 Jun', date)).toBe(false);
  });
});

describe('normalizeBooking (every booking shape in production)', () => {
  it('normalizes the legacy shape: status case, commision typo, ISO date', () => {
    const booking = normalizeBooking(legacyBooking());
    expect(booking.status).toBe('confirmed');
    expect(booking.commission).toBe(55);
    expect(booking).not.toHaveProperty('commision');
    expect(booking.bookingDate).toBeInstanceOf(Date);
    expect(booking.bookingDate.toISOString()).toBe('2025-08-21T09:30:00.000Z');
    expect(booking.slotDate).toEqual({ day: 24, month: 'May' });
  });

  it('keeps the stored map available (not serialized) as booking.raw', () => {
    const raw = onlineBooking();
    const booking = normalizeBooking(raw);
    expect(booking.raw).toBe(raw);
    expect(JSON.parse(JSON.stringify(booking))).not.toHaveProperty('raw');
  });

  it('fills a missing turfId from the turf document', () => {
    const { turfId: _drop, ...noTurf } = onlineBooking();
    expect(normalizeBooking(noTurf, FAKE.TURF_ID).turfId).toBe(FAKE.TURF_ID);
  });

  it('marks confirmed, pending, blocked and offline bookings as blocking', () => {
    expect(isBlocking(normalizeBooking(onlineBooking()))).toBe(true);
    expect(isBlocking(normalizeBooking(legacyBooking()))).toBe(true); // "Confirmed"
    expect(isBlocking(normalizeBooking(offlineBooking()))).toBe(true);
    expect(isBlocking(normalizeBooking(whatsappBlockedSlot()))).toBe(true);
    expect(isBlocking(normalizeBooking(cancelledBooking()))).toBe(false);
  });
});

describe('bookingWriteSchema', () => {
  const valid = {
    turfId: FAKE.TURF_ID,
    timeSlot: '9 AM - 10 AM',
    daySlot: 'Saturday',
    monthSlot: '23 May',
    status: 'blocked',
    bookingDate: Timestamp.now(),
  };

  it('accepts a new booking and keeps extra fields', () => {
    expect(bookingWriteSchema.parse({ ...valid, source: 'admin' }).source).toBe('admin');
  });

  it('rejects bad statuses, malformed monthSlot and serverTimestamp inside the array', () => {
    expect(bookingWriteSchema.safeParse({ ...valid, status: 'Confirmed' }).success).toBe(false);
    expect(bookingWriteSchema.safeParse({ ...valid, monthSlot: '2026-05-23' }).success).toBe(false);
    expect(
      bookingWriteSchema.safeParse({ ...valid, bookingDate: FieldValue.serverTimestamp() }).success,
    ).toBe(false);
  });
});
