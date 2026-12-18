/**
 * Registers every feature's payment purpose handler (payments/purposes.js) by importing it.
 * Imported by app.js and scripts/payments-jobs.js, so the API and the payments job handle the
 * same purposes.
 */
import '#src/modules/coaching/enrollments.service.js';
import '#src/modules/coaching/trials.service.js';
import '#src/modules/tournaments/tournament-payments.js';
import '#src/modules/turf-bookings/turf-bookings.service.js';
