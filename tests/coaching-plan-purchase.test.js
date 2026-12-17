// COACHING_PLAN_PURCHASE=coach (the production default): the apps only show a coach's plans
// after a trial; the coach sells them offline, so buying or renewing in the app is refused.
import { describe, expect, it } from 'vitest';

process.env.COACHING_PLAN_PURCHASE = 'coach'; // before the config is first imported

const { assertPlanPurchaseInApp } = await import('#src/modules/coaching/enrollments.service.js');
const { planViews } = await import('#src/modules/coaching/plans.service.js');

const plan = {
  id: 'p1',
  coachId: 'c1',
  name: 'Weekend batch',
  sportId: 'cricket',
  format: 'group',
  mode: 'venue',
  venue: null,
  sessionsPerWeek: 2,
  sessionMinutes: 60,
  schedule: [],
  capacity: 10,
  active: true,
  prices: [
    { months: 1, price: 2000 },
    { months: 3, price: 5400 },
  ],
};

describe('plans sold by the coach', () => {
  it('refuses buying or renewing a plan in the app', () => {
    expect(() => assertPlanPurchaseInApp()).toThrow(
      expect.objectContaining({ statusCode: 403, code: 'PLAN_PURCHASE_DISABLED' }),
    );
  });

  it("shows the coach's own price, no platform fee, even before a commission is set", () => {
    const view = planViews.public(plan, { taken: 4, sellable: false });
    expect(view).toMatchObject({ available: true, seatsLeft: 6 });
    expect(view.prices).toEqual([
      { months: 1, price: 2000, platformFee: 0, total: 2000 },
      { months: 3, price: 5400, platformFee: 0, total: 5400 },
    ]);
    expect(planViews.public(plan, { taken: 10, sellable: true }).available).toBe(false);
  });
});
