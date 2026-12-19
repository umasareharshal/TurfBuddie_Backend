/**
 * Runs the scheduled housekeeping jobs inside the server process, the same work as the npm
 * scripts (scripts/*-jobs.js), so a single always-on container needs no external scheduler:
 *
 *   payments       reconcileService.runDueJobs     expire unpaid payments, late captures, refunds
 *   turf           turfBookingsService.runDueJobs  expire unpaid slot holds, complete bookings
 *   notifications  reminderJobs.runDue             reminder pushes
 *   coaching       trialsService + enrollmentsService runDueJobs
 *
 * Intervals come from config.jobs (JOBS_*_INTERVAL_MINUTES; on by default only in production,
 * 0 = off). A job never overlaps itself: a run still going when the next is due is skipped.
 * Every job is idempotent, so a second server instance, or a manual npm run, is harmless.
 */
import { config } from '#src/config/index.js';
import { logger } from '#src/core/logger.js';
import { enrollmentsService } from '#src/modules/coaching/enrollments.service.js';
import { trialsService } from '#src/modules/coaching/trials.service.js';
import { reminderJobs } from '#src/modules/notifications/reminder-jobs.js';
import '#src/modules/payment-purposes.js';
import { reconcileService } from '#src/modules/payments/reconcile.service.js';
import { turfBookingsService } from '#src/modules/turf-bookings/turf-bookings.service.js';

/** The jobs, by name. Each receives { log } and resolves to a summary that is logged. */
export const JOBS = Object.freeze({
  payments: ({ log }) => reconcileService.runDueJobs({ log }),
  turf: ({ log }) => turfBookingsService.runDueJobs({ log }),
  notifications: ({ log }) => reminderJobs.runDue({ log }),
  coaching: async ({ log }) => ({
    trials: await trialsService.runDueJobs({ log }),
    plans: await enrollmentsService.runDueJobs({ log }),
  }),
});

const intervalsFromConfig = () => ({
  payments: config.jobs.paymentsIntervalMinutes,
  turf: config.jobs.turfIntervalMinutes,
  notifications: config.jobs.notificationsIntervalMinutes,
  coaching: config.jobs.coachingIntervalMinutes,
});

export const jobScheduler = {
  /**
   * Starts one timer per enabled job.
   * @param {object} [options]
   * @param {import('pino').Logger} [options.log]
   * @param {Record<string, number>} [options.intervals] minutes per job name (0 = off)
   * @param {Record<string, Function>} [options.jobs]
   * @returns {() => void} stop
   */
  start({ log = logger, intervals = intervalsFromConfig(), jobs = JOBS } = {}) {
    const timers = [];
    const enabled = {};
    for (const [name, run] of Object.entries(jobs)) {
      const minutes = intervals[name] ?? 0;
      if (!minutes) continue;
      enabled[name] = minutes;
      let running = false;
      const timer = setInterval(() => {
        if (running) {
          log.warn({ job: name }, 'Scheduled job still running, skipped this run');
          return;
        }
        running = true;
        const startedAt = Date.now();
        Promise.resolve()
          .then(() => run({ log }))
          .then((result) =>
            log.info(
              { job: name, durationMs: Date.now() - startedAt, result },
              'Scheduled job finished',
            ),
          )
          .catch((err) => log.error({ err, job: name }, 'Scheduled job failed'))
          .finally(() => {
            running = false;
          });
      }, minutes * 60_000);
      timer.unref();
      timers.push(timer);
    }
    if (timers.length) log.info({ intervalsMinutes: enabled }, 'Scheduled jobs started');
    else log.info('Scheduled jobs disabled (JOBS_*_INTERVAL_MINUTES)');
    return () => timers.forEach((timer) => clearInterval(timer));
  },
};
