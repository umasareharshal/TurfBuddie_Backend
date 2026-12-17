import { describe, expect, it } from 'vitest';

import { normalizeBooking } from '#src/modules/bookings/booking.model.js';
import { myBookingsView, slotStartHour } from '#src/modules/bookings/my-bookings.service.js';

const turf = {
  name: 'Green Field',
  imageurl: 'https://example.com/t.jpg',
  address: 'Ring Road',
  rating: 4.5,
};
const booking = (raw) =>
  Object.assign(
    normalizeBooking(
      { turfId: 't1', userUid: 'u1', status: 'confirmed', price: 800, ...raw },
      't1',
    ),
    { turf },
  );

// 12:30 IST on 10 Dec 2026
const NOW = new Date('2026-12-10T07:00:00Z');
const bookedAt = new Date('2026-12-01T10:00:00Z');

describe('my bookings', () => {
  it('reads the start hour of a slot label', () => {
    expect(slotStartHour('6 PM - 7 PM')).toBe(18);
    expect(slotStartHour('12 AM - 1 AM')).toBe(0);
    expect(slotStartHour('12 PM - 1 PM')).toBe(12);
    expect(slotStartHour('9 AM')).toBe(9);
    expect(slotStartHour('')).toBe(99);
  });

  it('splits upcoming and past by the play date in India, soonest upcoming first', () => {
    const view = myBookingsView(
      [
        booking({
          monthSlot: '15 Dec',
          timeSlot: '7 PM - 8 PM',
          bookingDate: bookedAt,
          transactionId: 'a',
        }),
        booking({
          monthSlot: '10 Dec',
          timeSlot: '6 AM - 7 AM',
          bookingDate: bookedAt,
          transactionId: 'b',
        }),
        booking({
          monthSlot: '15 Dec',
          timeSlot: '6 PM - 7 PM',
          bookingDate: bookedAt,
          transactionId: 'c',
        }),
        booking({
          monthSlot: '5 Dec',
          timeSlot: '6 PM - 7 PM',
          bookingDate: bookedAt,
          transactionId: 'd',
        }),
        booking({
          monthSlot: '20 Dec',
          timeSlot: '6 PM - 7 PM',
          bookingDate: bookedAt,
          status: 'cancelled',
          transactionId: 'e',
        }),
      ],
      NOW,
    );
    // Today's booking counts as upcoming (date, not time); cancelled ones are past.
    expect(view.upcoming.map((b) => b.transactionId)).toEqual(['b', 'c', 'a']);
    expect(view.past.map((b) => b.transactionId)).toEqual(['e', 'd']);
    expect(view.total).toBe(5);
    expect(view.upcoming[0]).toMatchObject({
      turf: { id: 't1', name: 'Green Field', rating: 4.5 },
      date: '2026-12-10',
      status: 'confirmed',
      price: 800,
      bookedAt: '2026-12-01T10:00:00.000Z',
    });
    expect(view.upcoming[0]).not.toHaveProperty('commission');
  });

  it('leaves out expired holds and full-payment checkouts, keeps running split holds', () => {
    const view = myBookingsView(
      [
        booking({
          monthSlot: '12 Dec',
          timeSlot: '6 PM - 7 PM',
          status: 'pending',
          bookingDate: bookedAt,
          holdExpiresAt: '2026-12-10T06:00:00Z',
          transactionId: 'old',
        }),
        booking({
          monthSlot: '12 Dec',
          timeSlot: '7 PM - 8 PM',
          status: 'pending',
          bookingDate: bookedAt,
          holdExpiresAt: '2026-12-10T07:20:00Z',
          transactionId: 'live',
          splitGroupId: 'split1',
        }),
        // Paying in full right now: not a booking yet.
        booking({
          monthSlot: '12 Dec',
          timeSlot: '8 PM - 9 PM',
          status: 'pending',
          bookingDate: bookedAt,
          holdExpiresAt: '2026-12-10T07:20:00Z',
          transactionId: 'order_checkout',
        }),
      ],
      NOW,
    );
    expect(view.total).toBe(1);
    expect(view.upcoming[0]).toMatchObject({
      transactionId: 'live',
      status: 'pending',
      holdExpiresAt: '2026-12-10T07:20:00.000Z',
    });
  });
});
