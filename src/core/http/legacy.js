/**
 * Routes migrated from the Next.js app keep their old response contracts, so the web app
 * only needs a new base URL. Old routes answered errors with `{ "error": "<message>" }`.
 *
 * - `legacyErrors` (router middleware) makes the global error handler use that shape.
 * - `legacyRoute(handler, fallbackMessage)` turns unexpected errors into the route's old
 *   generic 500 message (e.g. "Failed to fetch turfs") instead of leaking details.
 */
import { AppError } from '#src/core/errors/index.js';

export function legacyErrors(_req, res, next) {
  res.locals.errorFormat = 'legacy';
  next();
}

/**
 * @param {import('express').RequestHandler} handler
 * @param {string} fallbackMessage
 * @returns {import('express').RequestHandler}
 */
export function legacyRoute(handler, fallbackMessage) {
  return async (req, res, next) => {
    try {
      await handler(req, res, next);
    } catch (err) {
      if (err instanceof AppError) return next(err);
      req.log.error({ err }, fallbackMessage);
      res.status(500).json({ error: fallbackMessage });
    }
  };
}
