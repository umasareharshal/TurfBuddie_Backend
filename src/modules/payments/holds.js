/**
 * Temporary reservations of loyalty points and coupon uses while a booking is being paid.
 *
 * A reservation is stored as `holds.{ref}` on the account / coupon document, with the same
 * `expiresAt` as the slot hold (BOOKING_HOLD_MINUTES). Like slot holds, an expired reservation
 * simply stops counting, so nothing has to run when a checkout is abandoned. Reservations are
 * turned into a real deduction / redemption only when the payment is confirmed.
 *
 *   ref = "order_<orderId>"  (Orders API, FULL and SPLIT; consumed when confirmed)
 *   ("booking_..." / "split_..." refs from retired checkouts may remain; expired, they no
 *   longer count.)
 */

export const holdRef = Object.freeze({
  order: (orderId) => `order_${orderId}`,
});

const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

export function isHoldActive(hold, now = new Date()) {
  const expires = Date.parse(hold?.expiresAt);
  return Number.isFinite(expires) && expires > now.getTime();
}

/** Active reservations as [ref, hold] pairs, optionally without `exceptRef`. */
export function activeHolds(holds, now = new Date(), exceptRef = null) {
  if (!isPlainObject(holds)) return [];
  return Object.entries(holds).filter(
    ([ref, hold]) => ref !== exceptRef && isPlainObject(hold) && isHoldActive(hold, now),
  );
}

/** Points reserved by active checkouts (other than `exceptRef`). */
export function heldPoints(holds, now = new Date(), exceptRef = null) {
  return activeHolds(holds, now, exceptRef).reduce(
    (sum, [, hold]) => sum + (Number.isFinite(hold.points) ? Math.max(0, hold.points) : 0),
    0,
  );
}

/**
 * The holds map to store: expired entries dropped, `drop` removed, `add` ({ [ref]: hold })
 * merged in. Always returns a new plain object.
 */
export function pruneHolds(holds, now = new Date(), { drop = null, add = null } = {}) {
  return {
    ...Object.fromEntries(activeHolds(holds, now, drop)),
    ...(add ?? {}),
  };
}
