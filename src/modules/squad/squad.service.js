import { runTransaction } from '#src/core/db/transaction.js';
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from '#src/core/errors/index.js';
import { cleanName } from '#src/modules/coaching/coaching.model.js';
import { fromIst, toIst } from '#src/modules/coaching/trial-time.js';
import { loyaltyService } from '#src/modules/loyalty/loyalty.service.js';
import { squadPush } from '#src/modules/notifications/push-messages.js';
import { pushNotifications } from '#src/modules/notifications/push-notifications.js';
import { toE164India } from '#src/modules/users/phone.js';
import { usersRepository } from '#src/modules/users/users.repository.js';

import {
  INVITE_CLOSED_REASON,
  INVITE_STATUS,
  effectiveStatus,
  inviteIdOf,
} from './invite.model.js';
import { invitesRepository } from './invites.repository.js';
import {
  LISTING_STATUS,
  OUTCOME,
  applyOutcome,
  isOpen,
  reliabilityOf,
  sameText,
  whatsappLink,
  windowProblem,
} from './listing.model.js';
import { squadRepository } from './squad.repository.js';

const iso = (d) => (d ? d.toISOString() : null);

/** India-time date and times of a listing's window, for display. */
function windowOf(listing) {
  const from = listing.availableFrom ? toIst(listing.availableFrom) : null;
  const to = listing.availableTo ? toIst(listing.availableTo) : null;
  return {
    date: from?.date ?? null,
    from: from?.time ?? null,
    to: to?.time ?? null,
    availableFrom: iso(listing.availableFrom),
    availableTo: iso(listing.availableTo),
  };
}

const baseView = (listing) => ({
  id: listing.id,
  name: listing.name,
  sport: listing.sport,
  city: listing.city,
  area: listing.area,
  ...windowOf(listing),
  skillLevel: listing.skillLevel,
  position: listing.position,
  note: listing.note,
});

/**
 * The player's contact details. The ONLY place phone / WhatsApp leave the server: given to the
 * captain once the player accepted their invite (a picked listing), never before.
 */
const contactOf = (listing) =>
  listing?.phone
    ? { phone: listing.phone, whatsapp: listing.phone, whatsappLink: whatsappLink(listing.phone) }
    : { phone: null, whatsapp: null, whatsappLink: null };

/** Same keys, all null: what the captain sees while an invite is not accepted. */
const HIDDEN_CONTACT = Object.freeze({ phone: null, whatsapp: null, whatsappLink: null });

/** The game window of an invite (copied from the listing when it was sent). */
const inviteBase = (invite, now) => ({
  id: invite.id,
  inviteId: invite.id,
  listingId: invite.listingId,
  status: effectiveStatus(invite, now),
  closedReason: invite.closedReason ?? null,
  message: invite.message ?? null,
  sport: invite.sport,
  city: invite.city,
  area: invite.area,
  ...windowOf(invite),
  skillLevel: invite.skillLevel,
  createdAt: iso(invite.createdAt),
  respondedAt: iso(invite.respondedAt),
  expiresAt: iso(invite.expiresAt),
});

export const inviteViews = {
  /**
   * An invite the player received (Fill My Squad > Invites): who invited them, and whether
   * they can still accept or reject it. No phone number of anyone.
   */
  incoming(invite, now = new Date()) {
    const base = inviteBase(invite, now);
    const pending = base.status === INVITE_STATUS.PENDING;
    return {
      ...base,
      playerName: invite.playerName,
      captain: { name: invite.captainName ?? null },
      canAccept: pending,
      canReject: pending,
    };
  },

  /**
   * An invite the captain sent. `listing` is only needed for an accepted invite: the player's
   * phone and WhatsApp are returned then, and only then (enforced here, whatever the caller).
   */
  sent(invite, listing = null, now = new Date()) {
    const base = inviteBase(invite, now);
    const accepted =
      base.status === INVITE_STATUS.ACCEPTED &&
      listing?.pickedBy === invite.captainUid &&
      listing?.userId === invite.playerUid;
    return {
      ...base,
      playerName: invite.playerName,
      player: {
        name: invite.playerName,
        ...(accepted ? contactOf(listing) : HIDDEN_CONTACT),
      },
      contactUnlocked: accepted,
      canCancel: base.status === INVITE_STATUS.PENDING,
    };
  },
};

export const squadViews = {
  /**
   * A listing other logged-in users browse: the player's reliability, never their phone or
   * WhatsApp (shared only once they accept an invite). `invite` = the caller's own invite for
   * this listing, if any ({ id, status }).
   */
  browse(listing, stats, invite = null, now = new Date()) {
    return {
      ...baseView(listing),
      reliability: reliabilityOf(stats),
      invite: invite ? { id: invite.id, status: effectiveStatus(invite, now) } : null,
    };
  },

  /** The player's own listing. */
  mine(listing) {
    return {
      ...baseView(listing),
      status: listing.status,
      expired: listing.status === LISTING_STATUS.ACTIVE && !isOpen(listing, new Date()),
      pickedByName: listing.pickedByName,
      pickedAt: iso(listing.pickedAt),
      outcome: listing.outcome,
      rating: listing.rating,
    };
  },

  /**
   * A player who accepted the captain's invite (the listing is picked by that captain): contact
   * details unlocked, plus what is needed to report the outcome.
   */
  picked(listing, now = new Date()) {
    return {
      ...baseView(listing),
      ...contactOf(listing),
      status: listing.status,
      pickedAt: iso(listing.pickedAt),
      outcome: listing.outcome,
      rating: listing.rating,
      canReport:
        listing.status === LISTING_STATUS.PICKED &&
        !listing.outcome &&
        Boolean(listing.availableFrom) &&
        listing.availableFrom <= now,
    };
  },
};

/** Whether a listing's window touches this India day ("YYYY-MM-DD"). */
function onDate(listing, date) {
  const dayStart = fromIst(date, '00:00');
  if (!dayStart || !listing.availableFrom || !listing.availableTo) return false;
  const dayEnd = new Date(dayStart.getTime() + 24 * 60 * 60 * 1000);
  return listing.availableFrom < dayEnd && listing.availableTo > dayStart;
}

async function statsByUser(userIds) {
  const unique = [...new Set(userIds)];
  const users = await Promise.all(unique.map((id) => usersRepository.findById(id)));
  return new Map(unique.map((id, i) => [id, users[i]?.squadStats ?? null]));
}

/**
 * The caller's own incoming invite. Another player's invite answers 404 (not 403), so invite
 * ids cannot be probed.
 */
async function ownInvite(uid, inviteId, tx) {
  const invite = await invitesRepository.findById(inviteId, { tx });
  if (!invite || invite.playerUid !== uid) throw new NotFoundError('Invite not found');
  return invite;
}

/** 409 unless the invite is still pending (and its game window not over). */
function assertAnswerable(invite, now) {
  const status = effectiveStatus(invite, now);
  if (status !== INVITE_STATUS.PENDING) {
    throw new ConflictError(
      status === INVITE_STATUS.EXPIRED
        ? 'This invite has expired'
        : `This invite was already ${status}`,
    );
  }
}

/** Marks the still-pending invites expired (inside the caller's transaction, after its reads). */
async function expirePending(invites, closedReason, now, tx) {
  for (const i of invites) {
    if (i.status !== INVITE_STATUS.PENDING) continue;
    await invitesRepository.update(
      i.id,
      { status: INVITE_STATUS.EXPIRED, closedReason, respondedAt: now },
      { tx },
    );
  }
}

export const squadService = {
  /**
   * Lists the caller as available to play. Name and phone come from their profile (or the
   * phone they logged in with). One open listing per sport.
   */
  async create(auth, body, now = new Date()) {
    const availableFrom = fromIst(body.date, body.from);
    const availableTo = fromIst(body.date, body.to);
    const problem = windowProblem(availableFrom, availableTo, now);
    if (problem) throw new BadRequestError(problem);

    const user = await usersRepository.findById(auth.uid);
    if (!user) throw new NotFoundError('Complete your profile first');
    const name = user.name?.trim();
    if (!name) throw new BadRequestError('Add your name to your profile first');
    const phone = toE164India(user.phone ?? auth.phoneNumber);
    if (!phone) throw new BadRequestError('Add a phone number to your profile first');

    const sport = cleanName(body.sport);
    const listingId = squadRepository.newId();

    await runTransaction(async (tx) => {
      const mine = await squadRepository.listByUser(auth.uid, { tx });
      if (mine.some((l) => isOpen(l, now) && sameText(l.sport, sport))) {
        throw new ConflictError(
          `You are already listed for ${sport}. Remove that listing to add a new one.`,
        );
      }
      await squadRepository.create(
        listingId,
        {
          userId: auth.uid,
          name: name.slice(0, 80),
          phone,
          sport,
          city: cleanName(body.city),
          area: body.area ? cleanName(body.area) : null,
          availableFrom,
          availableTo,
          skillLevel: body.skillLevel,
          position: body.position ?? null,
          note: body.note ?? null,
          status: LISTING_STATUS.ACTIVE,
          pickedBy: null,
          pickedByName: null,
          pickedAt: null,
          outcome: null,
          rating: null,
          reportedAt: null,
          expiresAt: availableTo,
        },
        { tx },
      );
    });
    return squadViews.mine(await squadRepository.findById(listingId));
  },

  /**
   * Open listings of other players, earliest first, optionally by sport, city and day. No
   * contact details: each listing carries the caller's own invite for it, if any.
   */
  async browse(uid, { sport, city, date } = {}, now = new Date()) {
    const [active, mine] = await Promise.all([
      squadRepository.listActive(),
      invitesRepository.listByCaptain(uid),
    ]);
    const inviteByListing = new Map(mine.map((i) => [i.listingId, i]));
    const found = active.filter(
      (l) =>
        l.userId !== uid &&
        isOpen(l, now) &&
        (!sport || sameText(l.sport, sport)) &&
        (!city || sameText(l.city, city)) &&
        (!date || onDate(l, date)),
    );
    const stats = await statsByUser(found.map((l) => l.userId));
    return found.map((l) =>
      squadViews.browse(l, stats.get(l.userId), inviteByListing.get(l.id) ?? null, now),
    );
  },

  async listMine(uid) {
    return (await squadRepository.listByUser(uid)).map((l) => squadViews.mine(l));
  },

  async listPicked(captainId) {
    const now = new Date();
    return (await squadRepository.listPickedBy(captainId)).map((l) => squadViews.picked(l, now));
  },

  /**
   * The player removes their listing. Only while nobody has picked them. Pending invites for it
   * expire in the same transaction.
   */
  async remove(uid, listingId, now = new Date()) {
    return runTransaction(async (tx) => {
      const listing = await squadRepository.findById(listingId, { tx });
      if (!listing) throw new NotFoundError('Listing not found');
      if (listing.userId !== uid) throw new ForbiddenError('This is not your listing');
      if (listing.status !== LISTING_STATUS.ACTIVE) {
        throw new ConflictError(
          listing.status === LISTING_STATUS.PICKED
            ? 'A captain has already picked you. Contact them if you cannot make it.'
            : 'This listing is already closed',
        );
      }
      const invites = await invitesRepository.listByListing(listingId, { tx });
      await squadRepository.update(listingId, { status: LISTING_STATUS.CLOSED }, { tx });
      await expirePending(invites, INVITE_CLOSED_REASON.LISTING_REMOVED, now, tx);
      return squadViews.mine({ ...listing, status: LISTING_STATUS.CLOSED });
    });
  },

  /**
   * A captain invites the player to their game. Nothing is shared yet: the player sees the
   * invite in Fill My Squad > Invites and accepts or rejects it there. Inviting again while it
   * is pending returns the same invite; after a rejection the same captain cannot invite again.
   * @returns {Promise<{ invite: object, listing: object, created: boolean }>}
   */
  async invite(auth, listingId, { message = null } = {}, now = new Date()) {
    const captain = await usersRepository.findById(auth.uid);
    const captainName = captain?.name?.trim().slice(0, 80) || null;
    const inviteId = inviteIdOf(listingId, auth.uid);

    const outcome = await runTransaction(async (tx) => {
      const [listing, existing] = await Promise.all([
        squadRepository.findById(listingId, { tx }),
        invitesRepository.findById(inviteId, { tx }),
      ]);
      if (!listing) throw new NotFoundError('Listing not found');
      if (listing.userId === auth.uid) throw new BadRequestError('You cannot invite yourself');
      if (!isOpen(listing, now)) throw new ConflictError('This player is no longer available');

      const status = existing ? effectiveStatus(existing, now) : null;
      if (status === INVITE_STATUS.PENDING) return { listing, invite: existing, created: false };
      if (status === INVITE_STATUS.REJECTED) {
        throw new ConflictError('This player declined your invite');
      }
      if (status === INVITE_STATUS.ACCEPTED) {
        throw new ConflictError('This player already accepted your invite');
      }
      // New, or cancelled / expired before: (re)send it.
      const invite = {
        listingId,
        playerUid: listing.userId,
        playerName: listing.name,
        captainUid: auth.uid,
        captainName,
        message: message ?? null,
        sport: listing.sport,
        city: listing.city,
        area: listing.area ?? null,
        availableFrom: listing.availableFrom,
        availableTo: listing.availableTo,
        skillLevel: listing.skillLevel ?? null,
        status: INVITE_STATUS.PENDING,
        closedReason: null,
        respondedAt: null,
        expiresAt: listing.expiresAt,
      };
      await invitesRepository.put(inviteId, invite, { tx });
      return {
        listing,
        invite: { id: inviteId, ...invite, createdAt: now, updatedAt: now },
        created: true,
      };
    });

    const invite = inviteViews.sent(outcome.invite, null, now);
    if (outcome.created) {
      // Only a pointer to the in-app list; the answer is given there.
      void pushNotifications.send(
        'squad_invite',
        [{ uid: outcome.listing.userId }],
        squadPush.squad_invite(invite, captainName),
        { once: `squad_invite_${inviteId}_${now.getTime()}`, ref: { listingId, inviteId } },
      );
    }
    const stats = await statsByUser([outcome.listing.userId]);
    return {
      invite,
      listing: squadViews.browse(
        outcome.listing,
        stats.get(outcome.listing.userId),
        outcome.invite,
        now,
      ),
      created: outcome.created,
    };
  },

  /**
   * Invites the player received, newest first. `status` filters (default pending; `all` for
   * every one). No phone number of anyone.
   */
  async listIncoming(uid, { status = INVITE_STATUS.PENDING } = {}, now = new Date()) {
    return (await invitesRepository.listByPlayer(uid))
      .map((i) => inviteViews.incoming(i, now))
      .filter((v) => status === 'all' || v.status === status);
  },

  /**
   * Invites the captain sent, newest first (default: all). The player's phone and WhatsApp only
   * on accepted ones.
   */
  async listSent(uid, { status = 'all' } = {}, now = new Date()) {
    const invites = (await invitesRepository.listByCaptain(uid)).filter(
      (i) => status === 'all' || effectiveStatus(i, now) === status,
    );
    const acceptedListingIds = [
      ...new Set(
        invites.filter((i) => i.status === INVITE_STATUS.ACCEPTED).map((i) => i.listingId),
      ),
    ];
    const listings = await Promise.all(
      acceptedListingIds.map((id) => squadRepository.findById(id)),
    );
    const byId = new Map(acceptedListingIds.map((id, i) => [id, listings[i]]));
    return invites.map((i) => inviteViews.sent(i, byId.get(i.listingId) ?? null, now));
  },

  /**
   * The player accepts an invite: the listing is picked by that captain, the invite accepted
   * and every other pending invite for the listing expired, in one transaction. Only then does
   * the captain get the player's phone and WhatsApp (GET /invites/sent, /listings/picked).
   */
  async acceptInvite(uid, inviteId, now = new Date()) {
    const result = await runTransaction(async (tx) => {
      const invite = await ownInvite(uid, inviteId, tx);
      if (invite.status === INVITE_STATUS.ACCEPTED) return { invite, changed: false };
      assertAnswerable(invite, now);
      // Reads first (Firestore transaction rule).
      const [listing, siblings] = await Promise.all([
        squadRepository.findById(invite.listingId, { tx }),
        invitesRepository.listByListing(invite.listingId, { tx }),
      ]);
      // Removed, already taken, or its window passed (a throw rolls the transaction back, so
      // nothing is written; the read-time status shows such invites as expired).
      if (!listing || listing.userId !== uid || !isOpen(listing, now)) {
        throw new ConflictError('This listing is no longer open');
      }
      const patch = { status: INVITE_STATUS.ACCEPTED, respondedAt: now, closedReason: null };
      await squadRepository.update(
        listing.id,
        {
          status: LISTING_STATUS.PICKED,
          pickedBy: invite.captainUid,
          pickedByName: invite.captainName ?? null,
          pickedAt: now,
        },
        { tx },
      );
      await invitesRepository.update(inviteId, patch, { tx });
      await expirePending(
        siblings.filter((i) => i.id !== inviteId),
        INVITE_CLOSED_REASON.ACCEPTED_OTHER,
        now,
        tx,
      );
      return { invite: { ...invite, ...patch }, changed: true };
    });
    const view = inviteViews.incoming(result.invite, now);
    if (result.changed) {
      void pushNotifications.send(
        'squad_invite_accepted',
        [{ uid: result.invite.captainUid }],
        squadPush.squad_invite_accepted(view),
        { once: `squad_invite_accepted_${inviteId}`, ref: { listingId: view.listingId, inviteId } },
      );
    }
    return { invite: view };
  },

  /** The player rejects an invite. Their phone and WhatsApp stay hidden. */
  async rejectInvite(uid, inviteId, now = new Date()) {
    const result = await runTransaction(async (tx) => {
      const invite = await ownInvite(uid, inviteId, tx);
      if (invite.status === INVITE_STATUS.REJECTED) return { invite, changed: false };
      assertAnswerable(invite, now);
      const patch = { status: INVITE_STATUS.REJECTED, respondedAt: now };
      await invitesRepository.update(inviteId, patch, { tx });
      return { invite: { ...invite, ...patch }, changed: true };
    });
    const view = inviteViews.incoming(result.invite, now);
    if (result.changed) {
      void pushNotifications.send(
        'squad_invite_rejected',
        [{ uid: result.invite.captainUid }],
        squadPush.squad_invite_rejected(view),
        { once: `squad_invite_rejected_${inviteId}`, ref: { listingId: view.listingId, inviteId } },
      );
    }
    return { invite: view };
  },

  /** The captain withdraws a pending invite (they may invite the player again later). */
  async cancelInvite(uid, inviteId, now = new Date()) {
    return runTransaction(async (tx) => {
      const invite = await invitesRepository.findById(inviteId, { tx });
      if (!invite || invite.captainUid !== uid) throw new NotFoundError('Invite not found');
      if (effectiveStatus(invite, now) !== INVITE_STATUS.PENDING) {
        throw new ConflictError(`This invite is already ${effectiveStatus(invite, now)}`);
      }
      const patch = { status: INVITE_STATUS.CANCELLED, respondedAt: now };
      await invitesRepository.update(inviteId, patch, { tx });
      return { invite: inviteViews.sent({ ...invite, ...patch }, null, now) };
    });
  },

  /**
   * The captain reports whether the picked player showed up (once, after the start). Updates
   * the player's reliability and credits loyalty points for a played game, all in one
   * transaction.
   */
  async reportOutcome(uid, listingId, { outcome, rating }, now = new Date()) {
    if (outcome === OUTCOME.NO_SHOW && rating) {
      throw new BadRequestError('Only rate a player who played');
    }
    let playerUid = null;
    const result = await runTransaction(async (tx) => {
      // Reads first (Firestore transaction rule).
      const listing = await squadRepository.findById(listingId, { tx });
      if (!listing) throw new NotFoundError('Listing not found');
      if (listing.pickedBy !== uid)
        throw new ForbiddenError('Only the captain who picked can report');
      if (listing.outcome || listing.status !== LISTING_STATUS.PICKED) {
        throw new ConflictError('The outcome was already reported');
      }
      if (!listing.availableFrom || listing.availableFrom > now) {
        throw new BadRequestError('You can report once the game time has started');
      }
      const player = await usersRepository.findById(listing.userId, { tx });

      const patch = {
        status: LISTING_STATUS.CLOSED,
        outcome,
        rating: rating ?? null,
        reportedAt: now,
      };
      await squadRepository.update(listingId, patch, { tx });
      if (player) {
        await usersRepository.update(
          listing.userId,
          { squadStats: applyOutcome(player.squadStats, outcome, rating) },
          { tx },
        );
      }
      const points =
        outcome === OUTCOME.PLAYED
          ? await loyaltyService.creditSquadPlay(listing.userId, listingId, { tx })
          : 0;
      playerUid = listing.userId;
      return { listing: squadViews.picked({ ...listing, ...patch }, now), pointsCredited: points };
    });
    // Not awaited: the captain's name is read after the answer.
    void usersRepository
      .findById(uid)
      .catch(() => null)
      .then((captain) =>
        pushNotifications.send(
          'squad_outcome',
          [{ uid: playerUid }],
          squadPush.squad_outcome(result.listing, {
            outcome,
            rating,
            points: result.pointsCredited,
            captainName: captain?.name,
          }),
          { once: `squad_outcome_${listingId}`, ref: { listingId } },
        ),
      );
    return result;
  },
};
