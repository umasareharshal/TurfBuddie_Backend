/**
 * Scheduled housekeeping, run over HTTP by a scheduler (Vercel Cron, or any cron service).
 * Each job is the same work as its `npm run *:jobs` script; all of them are idempotent and
 * transactional, so an overlapping or repeated run is harmless.
 *
 *   orders         expires unpaid orders, retries split captures and refunds   every minute
 *                  (the in-process sweep of src/server.js, which cannot run on Vercel)
 *   payments       expires unpaid payments, late captures, refund retries       every 5 minutes
 *   turf           expires unpaid slot-booking holds, auto-completes bookings   every 5 minutes
 *   coaching       trial / plan holds, reminders, plan endings                  every 15 minutes
 *   notifications  reminder pushes                                              every 5 minutes
 */
import { logger } from '#src/core/logger.js';
import { enrollmentsService } from '#src/modules/coaching/enrollments.service.js';
import { trialsService } from '#src/modules/coaching/trials.service.js';
import { reminderJobs } from '#src/modules/notifications/reminder-jobs.js';
import { orderExpiry } from '#src/modules/orders/order-expiry.js';
import '#src/modules/payment-purposes.js';
import { reconcileService } from '#src/modules/payments/reconcile.service.js';
import { turfBookingsService } from '#src/modules/turf-bookings/turf-bookings.service.js';

/** @type {Record<string, (log: import('pino').Logger) => Promise<unknown>>} */
const JOBS = {
  async orders(log) {
    const { checked } = await orderExpiry.sweep({ log });
    return { checked };
  },
  payments: (log) => reconcileService.runDueJobs({ log }),
  turf: (log) => turfBookingsService.runDueJobs({ log }),
  async coaching(log) {
    const trials = await trialsService.runDueJobs({ log });
    const plans = await enrollmentsService.runDueJobs({ log });
    return { trials, plans };
  },
  notifications: (log) => reminderJobs.runDue({ log }),
};

export const JOB_NAMES = Object.freeze(Object.keys(JOBS));

export const jobsService = {
  /** @param {string} name one of JOB_NAMES @returns {Promise<unknown>} the job's counts */
  async run(name, log = logger) {
    const started = Date.now();
    const result = await JOBS[name](log);
    log.info({ job: name, ms: Date.now() - started, result }, 'Scheduled job finished');
    return result;
  },
};
