/**
 * Regression: stored bookings have a monthSlot without a year ("20 Dec"). Online checkout,
 * the cart and the public availability used to match on day + month only, so a booking from
 * last December locked the same hour this December for customers, while the owner / admin
 * schedule (year-aware) showed it free. Every path now uses isOnBookingDate.
 */
import { describe, expect, it } from 'vitest';

const { isOnBookingDate, slotDayOf } = await import('#src/modules/bookings/booking-date.js');
const { normalizeBooking } = await import('#src/modules/bookings/booking.model.js');
const { slotTaken } = await import('#src/modules/payments/booking-slots.js');
const { hourStates } = await import('#src/modules/turf-ops/turf-schedule.js');

const NOW = new Date('2026-12-19T06:00:00Z');
const booking = (bookingDate, extra = {}) =>
  normalizeBooking(
    {
      turfId: 't1',
      timeSlot: '8 PM - 9 PM',
      daySlot: 'Sunday',
      monthSlot: '20 Dec',
      userUid: 'u1',
      status: 'confirmed',
      price: 1000,
      transactionId: 'pay_1',
      ...(bookingDate && { bookingDate }),
      ...extra,
    },
    't1',
  );

describe('year-aware slot matching', () => {
  it("last year's booking does not take this year's hour; this year's does", () => {
    const lastYear = booking('2025-12-15T10:00:00Z');
    const thisYear = booking('2026-12-18T10:00:00Z');
    expect(slotDayOf('20 Dec', NOW)).toBe('2026-12-20');
    expect(isOnBookingDate(lastYear, '2026-12-20')).toBe(false);
    expect(isOnBookingDate(thisYear, '2026-12-20')).toBe(true);

    expect(slotTaken([lastYear], '20 Dec', '8 PM - 9 PM', undefined, NOW)).toBe(false);
    expect(slotTaken([thisYear], '20 Dec', '8 PM - 9 PM', undefined, NOW)).toBe(true);
  });

  it('customers (checkout) and owners (schedule) agree on the same entries', () => {
    const entries = [
      booking('2025-12-15T10:00:00Z'),
      booking('2026-12-18T10:00:00Z', { timeSlot: '9 PM - 10 PM' }),
    ];
    const labels = ['8 PM - 9 PM', '9 PM - 10 PM'];
    const owner = hourStates(entries, '2026-12-20', labels, NOW);
    for (const label of labels) {
      const takenOnline = slotTaken(entries, '20 Dec', label, undefined, NOW);
      expect(takenOnline).toBe(owner.get(label).state !== 'available');
    }
  });

  it('an entry without a booking date (no year to tell) still takes the hour', () => {
    expect(slotTaken([booking(null)], '20 Dec', '8 PM - 9 PM', undefined, NOW)).toBe(true);
  });

  it('a booking made in December for January is matched in the next year', () => {
    const jan = booking('2026-12-28T10:00:00Z', { monthSlot: '2 Jan', daySlot: 'Saturday' });
    expect(isOnBookingDate(jan, '2027-01-02')).toBe(true);
    expect(isOnBookingDate(jan, '2026-01-02')).toBe(false);
  });
});
