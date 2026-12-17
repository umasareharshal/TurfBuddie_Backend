// Trials as leads for coaches: the coach cancels one trial, declined or unanswered new times
// are refunded in full, the coach is reminded to mark the outcome and the trial is completed
// automatically, and a completed trial tells the customer to see the coach's plans.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const store = new Map();
const notify = {
  booked: vi.fn(),
  proposed: vi.fn(),
  changedForCoach: vi.fn(),
  cancelled: vi.fn(),
  reminders: vi.fn(),
  completed: vi.fn(),
  outcomeReminder: vi.fn(),
};
// Refund engine: recorded in the cancel's transaction (request), sent after it (processRefund).
const request = vi.fn();
const processRefund = vi.fn();
const order = []; // what happened, in order

vi.mock('#src/modules/coaching/trials.repository.js', () => ({
  trialsRepository: {
    findById: async (id) => (store.has(id) ? { ...store.get(id) } : null),
    update: async (id, patch, { tx } = {}) => {
      order.push(tx ? `trial:${patch.status ?? 'update'}@tx` : `trial:${patch.status ?? 'update'}`);
      store.set(id, { ...store.get(id), ...patch });
    },
    listByStatus: async (status) => [...store.values()].filter((t) => t.status === status),
    getSettings: async () =>
      (await import('#src/modules/coaching/trial.model.js')).TRIAL_SETTINGS_DEFAULTS,
  },
}));
vi.mock('#src/modules/coaching/coaches.repository.js', () => ({
  coachesRepository: {
    findByUid: async (uid) => (uid === 'coachUid' ? { id: 'c1', uid, status: 'approved' } : null),
  },
}));
vi.mock('#src/modules/payments/payments.repository.js', () => ({
  paymentsRepository: { findById: async (id) => ({ id }) },
}));
vi.mock('#src/modules/payments/refund.service.js', () => ({
  refundService: { request, processRefund },
}));
vi.mock('#src/core/db/transaction.js', () => ({
  runTransaction: async (fn) => {
    const result = await fn({ tx: true });
    order.push('commit');
    return result;
  },
}));
vi.mock('#src/modules/coaching/trial-notifications.js', () => ({ trialNotifications: notify }));

const { trialsService } = await import('#src/modules/coaching/trials.service.js');

const HOUR = 60 * 60_000;
const NOW = new Date('2026-12-14T06:00:00Z');
const plusHours = (h) => new Date(NOW.getTime() + h * HOUR);

const trial = (overrides = {}) => ({
  id: 't1',
  coachId: 'c1',
  coachName: 'Rohan',
  userUid: 'u1',
  customerName: 'Priya',
  customerPhone: '+919876543210',
  forWhom: 'self',
  studentName: 'Priya',
  studentAge: 20,
  skillLevel: 'beginner',
  mode: 'venue',
  venue: null,
  start: plusHours(10),
  durationMinutes: 60,
  status: 'confirmed',
  proposedStart: null,
  price: 299,
  paymentId: 'pay_1',
  refundStatus: 'none',
  reminderSentAt: plusHours(-1),
  ...overrides,
});

const put = (t) => store.set(t.id, t);

beforeEach(() => {
  store.clear();
  vi.clearAllMocks();
  order.length = 0;
  let amount = 0;
  request.mockImplementation(async (_payment, { amountPaise }, { tx }) => {
    order.push(tx ? 'refund:requested@tx' : 'refund:requested');
    amount = amountPaise;
    return { refundId: 'rf_1', amountPaise, status: 'requested' };
  });
  processRefund.mockImplementation(async () => {
    order.push('refund:sent');
    return { status: 'initiated', amountPaise: amount, gatewayRefundId: 'rfnd_1' };
  });
});

describe('the coach cancels one trial', () => {
  it('cancels an upcoming paid trial and refunds it in full', async () => {
    put(trial());
    const view = await trialsService.cancelByCoach(
      'coachUid',
      't1',
      { reason: 'Ground closed' },
      undefined,
      NOW,
    );
    expect(view).toMatchObject({ status: 'cancelled', cancelledBy: 'coach', canCancel: false });
    expect(request).toHaveBeenCalledWith(
      expect.objectContaining({ id: 't1' }),
      expect.objectContaining({ amountPaise: 29900 }),
      expect.anything(),
    );
    // Cancel and refund are written in one transaction; the refund is sent after the commit.
    expect(order).toEqual([
      'refund:requested@tx',
      'trial:cancelled@tx',
      'commit',
      'refund:sent',
      'trial:update',
    ]);
    expect(store.get('t1')).toMatchObject({ refundStatus: 'refunded', refundAmount: 299 });
    expect(notify.cancelled.mock.calls[0][1]).toMatch(
      /Reason: Ground closed\. ₹299 has been refunded/,
    );
  });

  it('a free trial is cancelled without a refund; a started trial must be marked instead', async () => {
    put(trial({ price: 0, paymentId: null }));
    await trialsService.cancelByCoach('coachUid', 't1', { reason: 'Unwell' }, undefined, NOW);
    expect(request).not.toHaveBeenCalled();
    expect(store.get('t1').status).toBe('cancelled');

    put(trial({ id: 't2', start: plusHours(-1) }));
    await expect(
      trialsService.cancelByCoach('coachUid', 't2', { reason: 'Unwell' }, undefined, NOW),
    ).rejects.toThrow(/already started/);
  });

  it("refuses another coach's trial", async () => {
    put(trial({ coachId: 'other' }));
    await expect(
      trialsService.cancelByCoach('coachUid', 't1', { reason: 'Unwell' }, undefined, NOW),
    ).rejects.toThrow(/not found/i);
  });
});

describe('new times proposed by the coach', () => {
  it('declining refunds a paid trial in full at once', async () => {
    put(trial({ status: 'proposed', proposedStart: plusHours(30) }));
    const view = await trialsService.declineProposal('u1', 't1', undefined, NOW);
    expect(view).toMatchObject({
      status: 'cancelled',
      cancelledBy: 'coach',
      refund: { status: 'refunded', amount: 299 },
    });
    expect(notify.changedForCoach).toHaveBeenCalled();
  });

  it('an unanswered new time is cancelled and refunded once it passes', async () => {
    put(trial({ status: 'proposed', proposedStart: plusHours(-0.5) }));
    put(trial({ id: 't2', status: 'proposed', proposedStart: plusHours(5) }));
    const result = await trialsService.runDueJobs({ now: NOW });
    expect(result.proposalsLapsed).toBe(1);
    expect(store.get('t1')).toMatchObject({ status: 'cancelled', refundStatus: 'refunded' });
    expect(store.get('t2').status).toBe('proposed');
    expect(notify.cancelled.mock.calls[0][1]).toMatch(/didn't confirm/);
  });
});

describe('the outcome of a trial', () => {
  it('the coach marks it completed: the customer is told to see the plans', async () => {
    put(trial({ start: plusHours(-2) }));
    const view = await trialsService.markOutcome('coachUid', 't1', 'completed', undefined, NOW);
    expect(view).toMatchObject({
      status: 'completed',
      completedBy: 'coach',
      canMarkOutcome: false,
    });
    expect(notify.completed).toHaveBeenCalledTimes(1);

    const mine = await trialsService.getMine('u1', 't1', NOW);
    expect(mine).toMatchObject({ status: 'completed', showCoachPlans: true });
  });

  it('a no-show does not tell the customer about plans', async () => {
    put(trial({ start: plusHours(-2) }));
    await trialsService.markOutcome('coachUid', 't1', 'no_show', undefined, NOW);
    expect(store.get('t1')).toMatchObject({ status: 'no_show', completedBy: 'coach' });
    expect(notify.completed).not.toHaveBeenCalled();
  });

  it('reminds the coach an hour after the end, then completes it after 24 hours', async () => {
    // Ended 1.5 h ago: reminded once.
    put(trial({ start: plusHours(-2.5) }));
    expect((await trialsService.runDueJobs({ now: NOW })).outcomeReminded).toBe(1);
    expect((await trialsService.runDueJobs({ now: NOW })).outcomeReminded).toBe(0);
    expect(notify.outcomeReminder).toHaveBeenCalledTimes(1);

    // 25 h after the end: completed by the system.
    const later = await trialsService.runDueJobs({ now: plusHours(25) });
    expect(later.autoCompleted).toBe(1);
    expect(store.get('t1')).toMatchObject({ status: 'completed', completedBy: 'system' });
    expect(notify.completed).toHaveBeenCalledTimes(1);
  });

  it('leaves trials that have not ended alone', async () => {
    put(trial({ start: plusHours(-0.5) }));
    const result = await trialsService.runDueJobs({ now: NOW });
    expect(result).toMatchObject({ outcomeReminded: 0, autoCompleted: 0 });
  });
});
