import { BadRequestError } from '#src/core/errors/index.js';
import { turfsRepository } from '#src/modules/turfs/turfs.repository.js';

import { venuesOf } from './coach-views.js';

/** One of the coach's venues, picked by key (`turf:<id>` / `other:<slug>`), as stored. */
export async function pickVenue(coach, venueKey) {
  const turfs = await turfsRepository.list({ activeOnly: true });
  const venues = venuesOf(coach, { turfs: new Map(turfs.map((t) => [t.id, t])) });
  const venue = venues.find((v) => v.key === venueKey);
  if (!venue) throw new BadRequestError("Pick one of the coach's venues (venueKey).");
  return {
    key: venue.key,
    type: venue.type,
    turfId: venue.turfId ?? null,
    name: venue.name ?? null,
    address: venue.address ?? null,
    area: venue.area ?? null,
  };
}
