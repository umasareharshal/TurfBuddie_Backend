import { Timestamp } from 'firebase-admin/firestore';

import { runTransaction } from '#src/core/db/transaction.js';
import { ConflictError, NotFoundError } from '#src/core/errors/index.js';
import { toSlotDate } from '#src/modules/bookings/booking-date.js';
import { BOOKING_STATUS } from '#src/modules/bookings/booking.model.js';
import { bookingsRepository } from '#src/modules/bookings/bookings.repository.js';

export const webhooksService = {
  /** Taken time slots of a turf on a date (no customer details). */
  async bookedSlots(turfId, date) {
    try {
      const bookings = await bookingsRepository.listByTurfAndDate(turfId, date, {
        blockingOnly: true,
      });
      return bookings.map((b) => b.timeSlot).filter(Boolean);
    } catch (err) {
      if (err instanceof NotFoundError)
        throw new NotFoundError(`Turf with ID '${turfId}' not found.`);
      throw err;
    }
  },

  /**
   * Blocks a slot (e.g. booked outside TurfBuddie). Same stored shape as the old route:
   * `{ turfId, daySlot: "<day number>", monthSlot, timeSlot, status: "blocked", bookingDate }`.
   * The old route answered 500 when the slot was taken; this answers 409.
   */
  async blockSlot({ turfId, date, timeSlot }) {
    const slotDate = toSlotDate(date);
    await runTransaction(async (tx) => {
      const existing = await bookingsRepository.findBlockingBooking(turfId, date, timeSlot, { tx });
      if (existing) throw new ConflictError('Slot already booked');
      await bookingsRepository.append(
        turfId,
        [
          {
            turfId,
            daySlot: String(slotDate.day),
            monthSlot: slotDate.monthSlot,
            timeSlot,
            status: BOOKING_STATUS.BLOCKED,
            bookingDate: Timestamp.now(),
          },
        ],
        { tx },
      );
    });
  },
};
