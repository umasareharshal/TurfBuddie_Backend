import { describe, expect, it } from 'vitest';

import {
  trialSettingsBody,
  trialCommissionBody,
  trialLedgerQuery,
} from '#src/modules/coaching/trials.schema.js';
import {
  isLead,
  ledgerLine,
  splitTrialPrice,
  trialBreakdown,
  trialStatement,
} from '#src/modules/coaching/trial-ledger.js';
import { refundEntries } from '#src/modules/payments/ledger.repository.js';

const day = (d) => new Date(`2026-12-${d}T05:00:00.000Z`);

const trial = (over = {}) => ({
  id: 't1',
  coachId: 'c1',
  studentName: 'Aarav',
  customerName: 'Priya',
  status: 'completed',
  start: day('10'),
  createdAt: day('05'),
  price: 300,
  commissionPercent: 20,
  commission: 60,
  coachShare: 240,
  paymentId: 'pay1',
  refundStatus: 'none',
  refundAmount: null,
  refundedAt: null,
  cancelledBy: null,
  ...over,
});

describe('trial commission split', () => {
  it('splits a paid trial price, rounding the commission to whole rupees', () => {
    expect(splitTrialPrice(300, 20)).toEqual({
      commissionPercent: 20,
      commission: 60,
      coachShare: 240,
    });
    expect(splitTrialPrice(299, 15)).toEqual({
      commissionPercent: 15,
      commission: 45,
      coachShare: 254,
    });
    expect(splitTrialPrice(300, 0)).toEqual({
      commissionPercent: 0,
      commission: 0,
      coachShare: 300,
    });
    expect(splitTrialPrice(300, 100)).toEqual({
      commissionPercent: 100,
      commission: 300,
      coachShare: 0,
    });
  });

  it('a free trial has no commission and nothing owed', () => {
    expect(splitTrialPrice(0, 20)).toEqual({
      commissionPercent: null,
      commission: 0,
      coachShare: 0,
    });
  });

  it('gives the payments ledger the split in paise, reversed in proportion on refund', () => {
    expect(trialBreakdown(trial())).toEqual({
      basePaise: 30000,
      commissionPaise: 6000,
      payeeSharePaise: 24000,
      payee: { type: 'coach', id: 'c1' },
      refundSplit: 'proportional',
    });
  });

  it('validates the admin settings and the per-coach %', () => {
    expect(trialSettingsBody.safeParse({ trialCommissionPercent: 25 }).success).toBe(true);
    expect(trialSettingsBody.safeParse({ trialCommissionPercent: 101 }).success).toBe(false);
    expect(trialCommissionBody.parse({ trialCommissionPercent: null })).toEqual({
      trialCommissionPercent: null,
    });
    expect(trialCommissionBody.safeParse({ trialCommissionPercent: 12.5 }).success).toBe(false);
    expect(trialCommissionBody.safeParse({}).success).toBe(false);
  });

  it('reads the ledger period as India dates, the end date included', () => {
    const q = trialLedgerQuery.parse({ from: '2026-12-01', to: '2026-12-31' });
    expect(q.from.toISOString()).toBe('2026-11-30T18:30:00.000Z');
    expect(q.to.toISOString()).toBe('2026-12-31T18:30:00.000Z');
    expect(trialLedgerQuery.parse({})).toEqual({ from: undefined, to: undefined });
    expect(trialLedgerQuery.safeParse({ from: '2026-12-31', to: '2026-12-01' }).success).toBe(
      false,
    );
  });
});

describe('trial ledger lines', () => {
  it('a paid trial: the coach earns the share, TurfBuddie the commission', () => {
    expect(ledgerLine(trial())).toMatchObject({
      trialId: 't1',
      type: 'paid',
      price: 300,
      commissionPercent: 20,
      commission: 60,
      coachShare: 240,
      refund: { status: 'none', amount: 0 },
      coachEarning: 240,
      platformEarning: 60,
    });
  });

  it('a full refund nets both to 0', () => {
    const line = ledgerLine(
      trial({ status: 'cancelled', refundStatus: 'refunded', refundAmount: 300 }),
    );
    expect(line).toMatchObject({ coachEarning: 0, platformEarning: 0, refund: { amount: 300 } });
  });

  it('a partial refund reverses both in proportion', () => {
    const line = ledgerLine(trial({ refundStatus: 'refunded', refundAmount: 150 }));
    expect(line).toMatchObject({ coachEarning: 120, platformEarning: 30 });
  });

  it('a refund not made yet changes nothing', () => {
    const line = ledgerLine(trial({ refundStatus: 'due', refundAmount: 300 }));
    expect(line).toMatchObject({ coachEarning: 240, platformEarning: 60, refund: { amount: 0 } });
  });

  it('a free trial is a ₹0 lead', () => {
    const line = ledgerLine(
      trial({ price: 0, commissionPercent: null, commission: 0, coachShare: 0, paymentId: null }),
    );
    expect(line).toMatchObject({
      type: 'free',
      price: 0,
      commission: 0,
      coachShare: 0,
      coachEarning: 0,
      platformEarning: 0,
    });
  });

  it('an older paid trial without a saved split: TurfBuddie kept it all', () => {
    const line = ledgerLine(
      trial({ commissionPercent: undefined, commission: undefined, coachShare: undefined }),
    );
    expect(line).toMatchObject({ commission: 300, coachShare: 0, coachEarning: 0 });
  });
});

describe('trial statement', () => {
  it('lists leads only: unpaid holds and unpaid cancels are not leads', () => {
    expect(isLead(trial())).toBe(true);
    expect(isLead(trial({ status: 'no_show' }))).toBe(true);
    expect(isLead(trial({ status: 'awaiting_payment', paymentId: null }))).toBe(false);
    expect(isLead(trial({ status: 'expired', paymentId: null }))).toBe(false);
    expect(isLead(trial({ status: 'cancelled', paymentId: null, cancelledBy: 'customer' }))).toBe(
      false,
    );
    // A free trial the customer cancelled was still a lead.
    expect(
      isLead(trial({ status: 'cancelled', price: 0, paymentId: null, cancelledBy: 'customer' })),
    ).toBe(true);
  });

  it('totals paid and free leads, newest booking first, filtered by booking date', () => {
    const trials = [
      trial({ id: 'a', createdAt: day('02') }),
      trial({
        id: 'b',
        createdAt: day('04'),
        price: 0,
        commission: 0,
        coachShare: 0,
        commissionPercent: null,
        paymentId: null,
        status: 'no_show',
      }),
      trial({
        id: 'c',
        createdAt: day('06'),
        status: 'cancelled',
        cancelledBy: 'coach',
        refundStatus: 'refunded',
        refundAmount: 300,
      }),
      trial({ id: 'd', createdAt: day('07'), status: 'expired', paymentId: null }),
      trial({ id: 'e', createdAt: day('20') }),
    ];
    const all = trialStatement(trials);
    expect(all.lines.map((l) => l.trialId)).toEqual(['e', 'c', 'b', 'a']);
    expect(all.totals).toEqual({
      leads: 4,
      paidLeads: 3,
      freeLeads: 1,
      byStatus: { completed: 2, cancelled: 1, no_show: 1 },
      collected: 900,
      refunded: 300,
      coachEarning: 480,
      platformEarning: 120,
    });

    const some = trialStatement(trials, { from: day('03'), to: day('10') });
    expect(some.lines.map((l) => l.trialId)).toEqual(['c', 'b']);
    expect(some.totals).toMatchObject({ leads: 2, coachEarning: 0, platformEarning: 0 });
  });
});

describe('payments ledger: refunds of a proportional split', () => {
  const payment = (over = {}) => ({
    id: 'p1',
    purpose: 'coaching_trial',
    referenceId: 't1',
    currency: 'INR',
    amountPaise: 29900,
    gatewayPaymentId: 'pay_1',
    rejectReason: null,
    breakdown: {
      basePaise: 29900,
      commissionPaise: 4500,
      payeeSharePaise: 25400,
      payee: { type: 'coach', id: 'c1' },
      refundSplit: 'proportional',
    },
    ...over,
  });
  const refund = (refundId, amountPaise) => ({ refundId, amountPaise, gatewayPaymentId: 'pay_1' });
  const byAccount = (entries) => Object.fromEntries(entries.map((e) => [e.account, e.amountPaise]));

  it('a full refund reverses the commission and the coach share', () => {
    expect(byAccount(refundEntries(payment(), refund('r1', 29900)))).toEqual({
      customer: -29900,
      commission: -4500,
      'payee:coach:c1': -25400,
    });
  });

  it('partial refunds add up exactly to the full split', () => {
    const first = refundEntries(payment(), refund('r1', 10001));
    const second = refundEntries(payment(), refund('r2', 19899), 10001);
    const total = {};
    for (const e of [...first, ...second])
      total[e.account] = (total[e.account] ?? 0) + e.amountPaise;
    expect(total).toEqual({ customer: -29900, commission: -4500, 'payee:coach:c1': -25400 });
    expect(new Set([...first, ...second].map((e) => e.id)).size).toBe(6);
  });

  it('reverses nothing but the customer entry otherwise', () => {
    const plain = payment({ breakdown: { ...payment().breakdown, refundSplit: undefined } });
    expect(refundEntries(plain, refund('r1', 29900)).map((e) => e.account)).toEqual(['customer']);
    const rejected = payment({ rejectReason: 'Slot taken' });
    expect(refundEntries(rejected, refund('r1', 29900)).map((e) => e.account)).toEqual([
      'customer',
    ]);
    const extra = { ...refund('r1', 29900), gatewayPaymentId: 'pay_other' };
    expect(refundEntries(payment(), extra).map((e) => e.account)).toEqual(['customer']);
  });
});
