import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { config } from '#src/config/index.js';
import { JOBS, jobScheduler } from '#src/modules/jobs/scheduler.js';

const fakeLog = () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() });
const flush = async () => {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
};

describe('job scheduler', () => {
  let stop = () => {};

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    stop();
    vi.useRealTimers();
  });

  it('knows the four jobs of the npm scripts', () => {
    expect(Object.keys(JOBS).sort()).toEqual(['coaching', 'notifications', 'payments', 'turf']);
  });

  it('is off by default outside production', () => {
    expect(config.jobs).toEqual({
      paymentsIntervalMinutes: 0,
      turfIntervalMinutes: 0,
      notificationsIntervalMinutes: 0,
      coachingIntervalMinutes: 0,
    });
    const log = fakeLog();
    stop = jobScheduler.start({ log });
    expect(vi.getTimerCount()).toBe(0);
    expect(log.info).toHaveBeenCalledWith('Scheduled jobs disabled (JOBS_*_INTERVAL_MINUTES)');
  });

  it('runs each enabled job on its own interval and skips jobs set to 0', async () => {
    const log = fakeLog();
    const jobs = {
      fast: vi.fn().mockResolvedValue({ done: 1 }),
      slow: vi.fn().mockResolvedValue({ done: 2 }),
      off: vi.fn(),
    };
    stop = jobScheduler.start({ log, jobs, intervals: { fast: 5, slow: 15, off: 0 } });

    expect(vi.getTimerCount()).toBe(2);
    expect(jobs.fast).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(15 * 60_000);
    expect(jobs.fast).toHaveBeenCalledTimes(3);
    expect(jobs.slow).toHaveBeenCalledTimes(1);
    expect(jobs.off).not.toHaveBeenCalled();
    expect(jobs.fast).toHaveBeenCalledWith({ log });
    expect(log.info).toHaveBeenCalledWith(
      expect.objectContaining({ job: 'slow', result: { done: 2 } }),
      'Scheduled job finished',
    );
  });

  it('does not start a run while the previous one is still going', async () => {
    const log = fakeLog();
    let finish;
    const job = vi.fn(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    stop = jobScheduler.start({ log, jobs: { job }, intervals: { job: 1 } });

    await vi.advanceTimersByTimeAsync(3 * 60_000);
    expect(job).toHaveBeenCalledTimes(1);
    expect(log.warn).toHaveBeenCalledTimes(2);

    finish({});
    await flush();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(job).toHaveBeenCalledTimes(2);
  });

  it('logs a failed run and keeps the schedule going', async () => {
    const log = fakeLog();
    const job = vi
      .fn()
      .mockRejectedValueOnce(new Error('boom'))
      .mockImplementationOnce(() => {
        throw new Error('sync boom');
      })
      .mockResolvedValue({});
    stop = jobScheduler.start({ log, jobs: { job }, intervals: { job: 1 } });

    await vi.advanceTimersByTimeAsync(3 * 60_000);
    expect(job).toHaveBeenCalledTimes(3);
    expect(log.error).toHaveBeenCalledTimes(2);
    expect(log.error).toHaveBeenCalledWith(
      expect.objectContaining({ job: 'job' }),
      'Scheduled job failed',
    );
  });

  it('stops every timer when stopped', async () => {
    const job = vi.fn().mockResolvedValue({});
    const stopNow = jobScheduler.start({
      log: fakeLog(),
      jobs: { a: job, b: job },
      intervals: { a: 1, b: 2 },
    });
    expect(vi.getTimerCount()).toBe(2);
    stopNow();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(job).not.toHaveBeenCalled();
  });
});
