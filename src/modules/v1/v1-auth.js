/**
 * API key check for /api/v1 (`Authorization: Bearer <key>`). Accepted, in this order:
 *   1. a V1_API_KEYS key (hash match)                     -> all venues
 *   2. HELLOTICK_API_KEY while V1_ACCEPT_LEGACY_HELLOTICK_KEY=true (switch-over, warned)
 *   3. a per-venue key stored on an active turf            -> that venue only
 * Sets `req.v1 = { client, venueId }`; venueId null means all venues.
 */
import { config } from '#src/config/index.js';
import { UnauthorizedError } from '#src/core/errors/index.js';
import { turfsRepository } from '#src/modules/turfs/turfs.repository.js';

import { hashApiKey, hexDigestsEqual, maskKey, stringsEqual } from './v1-keys.js';

const INVALID_KEY = 'Invalid or missing API key';

function bearer(req) {
  const header = req.headers.authorization ?? '';
  return header.startsWith('Bearer ') ? header.slice(7).trim() || null : null;
}

export function requireV1ApiKey() {
  return async (req, _res, next) => {
    const key = bearer(req);
    if (!key) throw new UnauthorizedError(INVALID_KEY);

    const hash = hashApiKey(key);
    const entry = config.v1.apiKeys.find((k) => hexDigestsEqual(k.hash, hash));

    let identity = null;
    if (entry) {
      identity = { client: entry.name, venueId: null };
    } else if (
      config.v1.acceptLegacyHellotickKey &&
      config.hellotick.apiKey &&
      stringsEqual(key, config.hellotick.apiKey)
    ) {
      identity = { client: 'legacy-hellotick-key', venueId: null };
      req.log.warn(
        { v1Client: identity.client },
        'v1 call authenticated with HELLOTICK_API_KEY; switch the HelloTick panel to a V1_API_KEYS key',
      );
    } else {
      const turf = await turfsRepository.findActiveByApiKey(key);
      if (turf) identity = { client: `venue:${turf.id}`, venueId: turf.id };
    }

    if (!identity) {
      req.log.warn({ key: maskKey(key) }, 'Rejected v1 API key');
      throw new UnauthorizedError(INVALID_KEY);
    }
    req.v1 = identity;
    req.log = req.log.child({ v1Client: identity.client });
    next();
  };
}
