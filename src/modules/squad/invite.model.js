/**
 * Fill My Squad invites: a captain asks an available player to join their game, and the player
 * accepts or rejects it inside the app (GET /api/squad/invites/incoming). Push notifications only
 * point to that list; the decision is never taken from a push.
 *
 *   squadInvites/{listingId}_{captainUid}   one per captain per listing
 *
 * Lifecycle:
 *
 *   pending --player accepts--> accepted   (the listing becomes picked by that captain; every
 *      |                                    other pending invite of the listing -> expired)
 *      |--player rejects--> rejected       (final: the same captain cannot invite again)
 *      |--captain cancels--> cancelled     (the captain may invite again)
 *      \--listing removed / another invite accepted--> expired (closedReason)
 *   A pending invite whose game window has passed reads as expired (effectiveStatus).
 *
 * Privacy: the player's phone and WhatsApp number are never stored on the invite. They are read
 * from the listing and shown to the captain only once the invite is accepted
 * (inviteViews.sent / contactOf).
 */
import { z } from 'zod';

import { fields } from '#src/core/db/fields.js';

export const INVITE_STATUS = Object.freeze({
  PENDING: 'pending',
  ACCEPTED: 'accepted',
  REJECTED: 'rejected',
  CANCELLED: 'cancelled',
  EXPIRED: 'expired',
});

/** Why an invite expired without an answer (`closedReason`). */
export const INVITE_CLOSED_REASON = Object.freeze({
  LISTING_REMOVED: 'listing_removed', // the player removed the listing
  ACCEPTED_OTHER: 'accepted_other', // the player accepted another captain
});

/** One invite per captain and listing: inviting twice returns the same invite. */
export const inviteIdOf = (listingId, captainUid) => `${listingId}_${captainUid}`;

const inviteReadSchema = z.object({
  listingId: fields.string(),
  playerUid: fields.string(),
  playerName: fields.string(),
  captainUid: fields.string(),
  captainName: fields.string(),
  message: fields.string(),
  sport: fields.string(),
  city: fields.string(),
  area: fields.string(),
  availableFrom: fields.date(),
  availableTo: fields.date(),
  skillLevel: fields.lower(),
  status: fields.lower(),
  closedReason: fields.lower(),
  respondedAt: fields.date(),
  expiresAt: fields.date(),
  createdAt: fields.date(),
  updatedAt: fields.date(),
});

export const normalizeInvite = (data) => inviteReadSchema.parse(data);

const inviteFields = {
  listingId: z.string().min(1),
  playerUid: z.string().min(1),
  playerName: z.string().min(1).max(80),
  captainUid: z.string().min(1),
  captainName: z.string().max(80).nullable(),
  message: z.string().max(200).nullable(),
  sport: z.string().min(1).max(40),
  city: z.string().min(1).max(60),
  area: z.string().max(60).nullable(),
  availableFrom: z.date(),
  availableTo: z.date(),
  skillLevel: z.string().max(20).nullable(),
  status: z.enum(Object.values(INVITE_STATUS)),
  closedReason: z.enum(Object.values(INVITE_CLOSED_REASON)).nullable(),
  respondedAt: z.date().nullable(),
  expiresAt: z.date(),
};

export const inviteWriteSchema = z.object(inviteFields).strict();
export const inviteUpdateSchema = z.object(inviteFields).partial().strict();

/**
 * The status the apps see: a pending invite whose game window is over reads as expired, even
 * before anything wrote it.
 */
export function effectiveStatus(invite, now = new Date()) {
  if (
    invite.status === INVITE_STATUS.PENDING &&
    (!invite.expiresAt || invite.expiresAt.getTime() <= now.getTime())
  ) {
    return INVITE_STATUS.EXPIRED;
  }
  return invite.status;
}
