/**
 * Coach ledger (src/modules/coaching/coach-ledger.js): trials and plan payments grouped by
 * India day / month, earnings totals (refunds, payouts), filters and period pagination.
 */
import { describe, expect, it } from 'vitest';

const { buildCoachLedger, defaultRange, planEntry } =
  await import('#src/modules/coaching/coach-ledger.js');

const at = (iso) => new Date(iso);
const NOW = at('2026-12-20T12:00:00+05:30');

const trial = (id, createdAt, extra = {}) => ({
  id,
  coachId: 'coach1',
  status: 'completed',
  createdAt: at(createdAt),
  start: at(createdAt),
  price: 500,
  commission: 100,
  coachShare: 400,
  commissionPercent: 20,
  paymentId: 'pay_x',
  refundStatus: 'none',
  customerName: 'Asha',
  studentName: 'Kabir',
  ...extra,
});

const payment = (id, paidAt, extra = {}) => ({
  id,
  coachId: 'coach1',
  enrollmentId: 'enr1',
  planId: 'plan1',
  kind: 'new',
  months: 1,
  planPrice: 3000,
  platformFee: 50,
  total: 3050,
  commission: 300,
  coachShare: 2700,
  status: 'captured',
  paidAt: at(paidAt),
  createdAt: at(paidAt),
  transferStatus: 'none',
  refundStatus: null,
  reversalStatus: null,
  ...extra,
});

const enrollments = [
  { id: 'enr1', customerName: 'Asha', studentName: 'Kabir', planName: 'Football 3x' },
];
const query = (q = {}) => ({
  groupBy: 'day',
  type: 'all',
  limit: 31,
  cursor: 0,
  entries: true,
  ...q,
});

describe('coach ledger', () => {
  const data = {
    trials: [
      trial('t1', '2026-12-18T10:00:00+05:30'),
      trial('t2', '2026-12-18T19:00:00+05:30', {
        price: 0,
        commission: 0,
        coachShare: 0,
        paymentId: null,
      }),
      trial('t3', '2026-12-19T09:00:00+05:30', {
        status: 'cancelled',
        refundStatus: 'refunded',
        refundAmount: 500,
      }),
      trial('hold', '2026-12-19T09:00:00+05:30', { status: 'awaiting_payment' }), // not a lead
      trial('old', '2026-11-02T09:00:00+05:30'),
    ],
    payments: [
      payment('p1', '2026-12-18T23:30:00+05:30'), // India 18 Dec (UTC 18:00)
      payment('p2', '2026-12-19T08:00:00+05:30', {
        kind: 'renewal',
        transferStatus: 'paid_offline',
      }),
      payment('pending', '2026-12-19T08:00:00+05:30', { status: 'pending' }), // not captured
    ],
    enrollments,
  };

  it('groups by India day (this month by default), newest first, with totals', () => {
    const ledger = buildCoachLedger(data, query(), NOW);
    expect(ledger.range).toEqual({ from: '2026-12-01', to: '2026-12-20' });
    expect(ledger.periods.map((p) => p.period)).toEqual(['2026-12-19', '2026-12-18']);

    const [dec19, dec18] = ledger.periods;
    expect(dec18.entries.map((e) => e.id)).toEqual(['p1', 't2', 't1']);
    expect(dec18.trials).toMatchObject({ leads: 2, paid: 1, free: 1 });
    expect(dec18.money).toMatchObject({ collected: 3550, coachEarning: 3100, owed: 2700 });
    // Fully refunded trial: the coach and TurfBuddie earn nothing from it.
    expect(dec19.entries.find((e) => e.id === 't3')).toMatchObject({
      coachEarning: 0,
      platformEarning: 0,
    });
    expect(dec19.money).toMatchObject({ paidOut: 2700, refunded: 500 });

    expect(ledger.totals).toMatchObject({
      bookings: 5,
      trials: { leads: 3 },
      plans: { payments: 2, newStudents: 1, renewals: 1 },
      money: {
        coachEarning: 5800,
        trialEarning: 400,
        planEarning: 5400,
        paidOut: 2700,
        owed: 2700,
      },
    });
    expect(dec18.entries[0]).toMatchObject({
      type: 'plan',
      customerName: 'Asha',
      details: { planName: 'Football 3x', kind: 'new' },
      payout: { status: 'owed' },
    });
  });

  it('groups by month over the last 12 months, filters by type and paginates periods', () => {
    const months = buildCoachLedger(data, query({ groupBy: 'month' }), NOW);
    expect(months.range).toEqual(defaultRange('month', NOW));
    expect(months.periods.map((p) => p.period)).toEqual(['2026-12', '2026-11']);

    const plansOnly = buildCoachLedger(data, query({ type: 'plan' }), NOW);
    expect(plansOnly.totals.bookings).toBe(2);

    const page1 = buildCoachLedger(data, query({ limit: 1 }), NOW);
    expect(page1.periods.map((p) => p.period)).toEqual(['2026-12-19']);
    expect(page1.page).toEqual({ limit: 1, cursor: 0, total: 2, hasMore: true, nextCursor: 1 });
    const page2 = buildCoachLedger(data, query({ limit: 1, cursor: 1 }), NOW);
    expect(page2.periods.map((p) => p.period)).toEqual(['2026-12-18']);
    expect(page2.page.hasMore).toBe(false);
    // Totals always cover the whole range, not just the page.
    expect(page2.totals.bookings).toBe(5);

    const range = buildCoachLedger(
      data,
      query({ from: '2026-11-01', to: '2026-11-30', entries: false }),
      NOW,
    );
    expect(range.periods).toEqual([expect.not.objectContaining({ entries: expect.anything() })]);
    expect(range.totals.bookings).toBe(1);
  });

  it('a refund after the coach was paid is to recover: it comes off the coach earning', () => {
    const line = planEntry(
      payment('p9', '2026-12-10T10:00:00+05:30', {
        transferStatus: 'paid_offline',
        refundStatus: 'processed',
        refundAmount: 1000,
        reversalStatus: 'manual',
        reversalAmount: 1000,
      }),
    );
    expect(line).toMatchObject({
      coachEarning: 1700,
      platformEarning: 350,
      payout: { status: 'paid_offline' },
    });
  });
});
