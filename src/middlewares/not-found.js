import { NotFoundError } from '#src/core/errors/index.js';

/** @type {import('express').RequestHandler} */
export function notFoundHandler(req, _res, next) {
  next(new NotFoundError(`Route ${req.method} ${req.originalUrl} not found`));
}
