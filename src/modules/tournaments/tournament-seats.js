/**
 * Tournament seats. A seat is taken by a paid team (`registeredTeams`) or held by a
 * registration that is being paid: `tournaments/{id}.holds.{registrationId} = { userUid,
 * expiresAt }`, with the same expiresAt as the registration's payment (BOOKING_HOLD_MINUTES).
 * Like the other holds in the app (payments/holds.js), an expired hold simply stops counting,
 * so nothing has to run when someone abandons the checkout. A hold is released when its
 * payment is completed (team added or refunded) or expires.
 *
 *   seats left = maxTeams - registeredTeams - active holds
 *
 * So while the last seat is being paid for, nobody else can start paying for it, and a team
 * that pays within its hold always gets its seat.
 */
import { activeHolds } from '#src/modules/payments/holds.js';

/** Active holds as [registrationId, { userUid, expiresAt }], optionally without one. */
export const activeSeatHolds = (tournament, now = new Date(), exceptRegistrationId = null) =>
  activeHolds(tournament?.holds, now, exceptRegistrationId);

/** Registration ids whose hold has expired (pruned when the document is next written). */
export const expiredSeatHolds = (tournament, now = new Date()) => {
  const active = new Set(activeSeatHolds(tournament, now).map(([id]) => id));
  return Object.keys(tournament?.holds ?? {}).filter((id) => !active.has(id));
};

/** Seats being paid for right now. */
export const heldSeats = (tournament, now = new Date(), exceptRegistrationId = null) =>
  activeSeatHolds(tournament, now, exceptRegistrationId).length;

/** Seats anyone can still register for (never negative). */
export const seatsLeft = (tournament, now = new Date(), exceptRegistrationId = null) =>
  Math.max(
    0,
    (tournament?.maxTeams ?? 0) -
      (tournament?.registeredTeams ?? 0) -
      heldSeats(tournament, now, exceptRegistrationId),
  );

/** The user's own registration being paid, if any: [registrationId, hold]. */
export const ownActiveHold = (tournament, userUid, now = new Date()) =>
  activeSeatHolds(tournament, now).find(([, hold]) => hold.userUid === userUid) ?? null;
