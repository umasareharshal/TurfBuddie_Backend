/**
 * Plan prices and plan dates. Pure functions, no I/O.
 *
 *   customer pays   = coach's price + platform fee        (fee = price x COACHING_PLATFORM_FEE_RATE)
 *   TurfBuddie gets = platform fee + commission           (commission = ₹ per student per month x months)
 *   coach gets      = coach's price - commission          (owed; paid by hand)
 *
 * The platform fee covers Razorpay's charges (client's decision), so the coach's share is never
 * reduced by them.
 */
import { addMinutes, fromIst, toIst } from './trial-time.js';

const round2 = (n) => Math.round(n * 100) / 100;

/**
 * @param {{ price: number, months: number, commissionPerMonth: number, feeRate: number }} p
 *   price = the coach's price for this length (whole rupees)
 */
export function priceBreakdown({ price, months, commissionPerMonth, feeRate }) {
  const platformFee = round2(price * feeRate);
  const total = round2(price + platformFee);
  const commission = commissionPerMonth * months;
  const coachShare = price - commission;
  return {
    months,
    planPrice: price,
    platformFee,
    total,
    amountPaise: Math.round(total * 100),
    commissionPerMonth,
    commission,
    coachShare,
    coachSharePaise: coachShare * 100,
  };
}

/** What the customer sees for one length: no commission or coach share. */
export const customerPrice = ({ months, planPrice, platformFee, total }) => ({
  months,
  price: planPrice,
  platformFee,
  total,
});

// ---------------------------------------------------------------- India dates ("YYYY-MM-DD")

export const todayIst = (now = new Date()) => toIst(now).date;

export function addDays(date, days) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** Whole days from `from` to `to` (negative when `to` is earlier). */
export const daysBetween = (from, to) =>
  Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);

/**
 * Last day of a plan that starts on `startDate` and runs `months` calendar months:
 * 5 Jan + 1 month -> 4 Feb; 31 Jan + 1 month -> 28 Feb (the month has no 31st, so the period
 * runs to its last day).
 */
export function endDateFor(startDate, months) {
  const [y, m, d] = startDate.split('-').map(Number);
  const targetMonth = m - 1 + months; // 0-based, may exceed 11
  const ty = y + Math.floor(targetMonth / 12);
  const tm = targetMonth % 12;
  const daysInTarget = new Date(Date.UTC(ty, tm + 1, 0)).getUTCDate();
  const next =
    d <= daysInTarget ? new Date(Date.UTC(ty, tm, d)) : new Date(Date.UTC(ty, tm + 1, 1)); // day overflows: the next period starts on the 1st
  next.setUTCDate(next.getUTCDate() - 1);
  return next.toISOString().slice(0, 10);
}

/** Start of an India day as an instant (00:00 IST). */
export const startOfIstDay = (date) => fromIst(date, '00:00');

/** End of an India day as an instant (next day 00:00 IST). */
export const endOfIstDay = (date) => addMinutes(fromIst(date, '00:00'), 24 * 60);
