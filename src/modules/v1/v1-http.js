/**
 * v1 responses keep the partner contract the HelloTick bot is built on:
 *   success: { success: true, ... }     errors: { success: false, message: "..." }
 */
import { AppError } from '#src/core/errors/index.js';

/** Router middleware: makes the global error handler answer in the v1 shape. */
export function v1Errors(_req, res, next) {
  res.locals.errorFormat = 'v1';
  next();
}

/** Unexpected errors -> 500 with the route's old generic message. */
export function v1Route(handler, fallbackMessage) {
  return async (req, res, next) => {
    try {
      await handler(req, res, next);
    } catch (err) {
      if (err instanceof AppError) return next(err);
      req.log.error({ err }, fallbackMessage);
      res.status(500).json({ success: false, message: fallbackMessage });
    }
  };
}

export class UnprocessableError extends AppError {
  constructor(message) {
    super(message, 422, 'UNPROCESSABLE');
  }
}
