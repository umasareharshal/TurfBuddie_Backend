import { runInBackground } from '#src/core/background.js';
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

export const squadViews = {
  /** A listing other logged-in users browse: contact details and the player's reliability. */
  browse(listing, stats) {
    return {
      ...baseView(listing),
      phone: listing.phone,
      whatsappLink: whatsappLink(listing.phone),
      reliability: reliabilityOf(stats),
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

  /** A player the captain picked, with what is needed to report the outcome. */
  picked(listing, now = new Date()) {
    return {
      ...baseView(listing),
      phone: listing.phone,
      whatsappLink: whatsappLink(listing.phone),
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

  /** Open listings of other players, earliest first, optionally by sport, city and day. */
  async browse(uid, { sport, city, date } = {}, now = new Date()) {
    const found = (await squadRepository.listActive()).filter(
      (l) =>
        l.userId !== uid &&
        isOpen(l, now) &&
        (!sport || sameText(l.sport, sport)) &&
        (!city || sameText(l.city, city)) &&
        (!date || onDate(l, date)),
    );
    const stats = await statsByUser(found.map((l) => l.userId));
    return found.map((l) => squadViews.browse(l, stats.get(l.userId)));
  },

  async listMine(uid) {
    return (await squadRepository.listByUser(uid)).map((l) => squadViews.mine(l));
  },

  async listPicked(captainId) {
    const now = new Date();
    return (await squadRepository.listPickedBy(captainId)).map((l) => squadViews.picked(l, now));
  },

  /** The player removes their listing. Only while nobody has picked them. */
  async remove(uid, listingId) {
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
      await squadRepository.update(listingId, { status: LISTING_STATUS.CLOSED }, { tx });
      return squadViews.mine({ ...listing, status: LISTING_STATUS.CLOSED });
    });
  },

  /** A captain takes the player for their game. First captain wins. The player gets a push. */
  async pick(auth, listingId, now = new Date()) {
    const captain = await usersRepository.findById(auth.uid);
    let playerUid = null;
    const view = await runTransaction(async (tx) => {
      const listing = await squadRepository.findById(listingId, { tx });
      if (!listing) throw new NotFoundError('Listing not found');
      if (listing.userId === auth.uid) throw new BadRequestError('You cannot pick yourself');
      if (!isOpen(listing, now)) {
        throw new ConflictError('This player is no longer available');
      }
      const patch = {
        status: LISTING_STATUS.PICKED,
        pickedBy: auth.uid,
        pickedByName: captain?.name?.trim().slice(0, 80) || null,
        pickedAt: now,
      };
      await squadRepository.update(listingId, patch, { tx });
      playerUid = listing.userId;
      return squadViews.picked({ ...listing, ...patch }, now);
    });
    runInBackground(
      pushNotifications.send(
        'squad_picked',
        [{ uid: playerUid }],
        squadPush.squad_picked(view, captain?.name),
        { once: `squad_picked_${listingId}`, ref: { listingId } },
      ),
    );
    return view;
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
    runInBackground(
      usersRepository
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
        ),
    );
    return result;
  },
};
