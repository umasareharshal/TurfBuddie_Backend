/**
 * Money helpers for the payments platform. Amounts are integer paise everywhere in the
 * payments layer (₹1 = 100 paise); rupees only appear at the edges (pricing, display).
 */

/** Rupees (number or numeric string) -> integer paise. */
export const toPaise = (rupees) => Math.round(Number(rupees) * 100);

/** Integer paise -> rupees (2 decimals). */
export const fromPaise = (paise) => Math.round(paise) / 100;

/** True for a whole, non-negative number of paise. */
export const isPaise = (value) => Number.isSafeInteger(value) && value >= 0;

/**
 * Splits a total into `count` shares for a split payment. Every member pays the same whole-rupee
 * share; the organizer (index 0) pays that share plus whatever is left over (the odd rupees and
 * any paise), so the shares always add up to the total exactly.
 *
 *   splitEqually(100_000, 3) -> [33_400, 33_300, 33_300]
 *
 * @param {number} totalPaise
 * @param {number} count
 * @returns {number[]}
 */
export function splitEqually(totalPaise, count) {
  if (!isPaise(totalPaise)) throw new TypeError('totalPaise must be a whole number of paise');
  if (!Number.isSafeInteger(count) || count < 1) throw new TypeError('count must be at least 1');
  const share = Math.floor(totalPaise / count / 100) * 100;
  return [totalPaise - share * (count - 1), ...Array.from({ length: count - 1 }, () => share)];
}
