import { waitUntil } from '@vercel/functions';

import { logger } from '#src/core/logger.js';

/**
 * Runs work after the response without making the caller wait (notifications, cart cleanup,
 * lazy sweeps). On Vercel the function is frozen once the response is sent, so the promise is
 * handed to `waitUntil` to keep it alive until it settles. Elsewhere (local server, tests)
 * `waitUntil` does nothing and the promise simply runs on.
 *
 * Never throws and never rejects: a failure is logged.
 *
 * @param {Promise<unknown> | undefined | null} promise
 */
export function runInBackground(promise) {
  if (!promise || typeof promise.then !== 'function') return;
  const settled = Promise.resolve(promise).catch((err) =>
    logger.warn({ err }, 'Background task failed'),
  );
  try {
    waitUntil(settled);
  } catch (err) {
    logger.warn({ err }, 'Could not register a background task');
  }
}
