import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createApp } from '#src/app.js';
import { runInBackground } from '#src/core/background.js';
import { enrollmentsService } from '#src/modules/coaching/enrollments.service.js';
import { trialsService } from '#src/modules/coaching/trials.service.js';
import { reminderJobs } from '#src/modules/notifications/reminder-jobs.js';
import { orderExpiry } from '#src/modules/orders/order-expiry.js';
import { reconcileService } from '#src/modules/payments/reconcile.service.js';
import { turfBookingsService } from '#src/modules/turf-bookings/turf-bookings.service.js';

vi.mock('#src/infrastructure/firebase.js', () => ({
  db: {},
  getFirebaseProjectId: () => 'unit-test',
}));

const SECRET = 'unit-tests-only-cron-secret'; // vitest.config.js
const app = createApp();

describe('scheduled job endpoints', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(orderExpiry, 'sweep').mockResolvedValue({ checked: 3, results: [{ id: 'x' }] });
    vi.spyOn(reconcileService, 'runDueJobs').mockResolvedValue({ expired: 1 });
    vi.spyOn(trialsService, 'runDueJobs').mockResolvedValue({ expired: 0, reminded: 2 });
    vi.spyOn(enrollmentsService, 'runDueJobs').mockResolvedValue({ holdsExpired: 1 });
    vi.spyOn(reminderJobs, 'runDue').mockResolvedValue({ booking: 4 });
    vi.spyOn(turfBookingsService, 'runDueJobs').mockResolvedValue({ expired: 1, completed: 0 });
  });

  it('rejects a call without the cron secret', async () => {
    const res = await request(app).get('/api/internal/jobs/orders');
    expect(res.status).toBe(401);
    expect(orderExpiry.sweep).not.toHaveBeenCalled();
  });

  it('rejects a wrong cron secret', async () => {
    const res = await request(app)
      .get('/api/internal/jobs/orders')
      .set('Authorization', `Bearer ${SECRET}-wrong`);
    expect(res.status).toBe(401);
    expect(orderExpiry.sweep).not.toHaveBeenCalled();
  });

  it('runs the order sweep and returns only the count (GET, as Vercel Cron calls it)', async () => {
    const res = await request(app)
      .get('/api/internal/jobs/orders')
      .set('Authorization', `Bearer ${SECRET}`);
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ job: 'orders', result: { checked: 3 } });
    expect(orderExpiry.sweep).toHaveBeenCalledOnce();
  });

  it.each([
    ['payments', () => reconcileService.runDueJobs],
    ['notifications', () => reminderJobs.runDue],
    ['turf', () => turfBookingsService.runDueJobs],
  ])('runs the %s job (POST)', async (job, fn) => {
    const res = await request(app)
      .post(`/api/internal/jobs/${job}`)
      .set('Authorization', `Bearer ${SECRET}`);
    expect(res.status).toBe(200);
    expect(res.body.data.job).toBe(job);
    expect(fn()).toHaveBeenCalledOnce();
  });

  it('runs both coaching jobs', async () => {
    const res = await request(app)
      .get('/api/internal/jobs/coaching')
      .set('Authorization', `Bearer ${SECRET}`);
    expect(res.status).toBe(200);
    expect(res.body.data.result).toEqual({
      trials: { expired: 0, reminded: 2 },
      plans: { holdsExpired: 1 },
    });
  });

  it('returns 404 for an unknown job', async () => {
    const res = await request(app)
      .get('/api/internal/jobs/nope')
      .set('Authorization', `Bearer ${SECRET}`);
    expect(res.status).toBe(404);
  });
});

describe('runInBackground', () => {
  it('swallows a rejection instead of leaving it unhandled', async () => {
    const failing = Promise.reject(new Error('boom'));
    expect(() => runInBackground(failing)).not.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  it('ignores a non-promise', () => {
    expect(() => runInBackground(undefined)).not.toThrow();
  });
});
