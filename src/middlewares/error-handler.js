import { ZodError, z } from 'zod';

import { config } from '#src/config/index.js';
import { AppError, TooManyRequestsError } from '#src/core/errors/index.js';

/**
 * Converts any thrown error into a consistent JSON error response. Must be registered last.
 * Express recognises error handlers by their 4 arguments, so `_next` must stay in the signature.
 *
 * @type {import('express').ErrorRequestHandler}
 */
export function errorHandler(err, req, res, _next) {
  let statusCode = 500;
  let code = 'INTERNAL_ERROR';
  let message = 'Something went wrong';
  let details;

  if (err instanceof AppError) {
    ({ statusCode, code, message, details } = err);
  } else if (err instanceof ZodError) {
    statusCode = 400;
    code = 'VALIDATION_ERROR';
    message = 'Validation failed';
    details = z.flattenError(err);
  } else if (typeof err === 'object' && err !== null) {
    // Errors raised by Express / body-parser (malformed JSON, payload too large, ...)
    const status = err.statusCode ?? err.status;
    if (status >= 400 && status < 500 && err.expose !== false) {
      statusCode = status;
      code = err.type === 'entity.parse.failed' ? 'INVALID_JSON' : 'BAD_REQUEST';
      message = err.message ?? 'Bad request';
    }
  }

  // Logged once, on the request's own line (see http-logger): 5xx with the error and its stack,
  // 4xx with the error code and reason.
  if (statusCode >= 500) {
    res.err = err instanceof Error ? err : new Error(String(err));
  } else {
    res.locals.logError = { error: code, reason: message };
  }

  // Never leak internal error messages to clients in production.
  if (statusCode >= 500 && !config.isProduction && err instanceof Error) {
    message = err.message;
  }

  const retryAfterSeconds = err instanceof TooManyRequestsError ? err.retryAfterSeconds : undefined;
  if (retryAfterSeconds !== undefined) res.set('Retry-After', String(retryAfterSeconds));

  // v1 partner API (HelloTick bot) contract: { success: false, message }.
  if (res.locals.errorFormat === 'v1') {
    res.status(statusCode).json({
      success: false,
      message: statusCode >= 500 && !(err instanceof AppError) ? 'Internal Server Error' : message,
      ...(retryAfterSeconds !== undefined && { retryAfterSeconds }),
    });
    return;
  }

  // Routes migrated from the Next.js app answer with their old shape: { error: "<message>" }.
  // AppError messages are written for clients (e.g. a 502 delivery failure), so they are kept;
  // unexpected 5xx errors never expose their message.
  if (res.locals.errorFormat === 'legacy') {
    const publicMessage =
      statusCode >= 500 && !(err instanceof AppError) ? 'Internal Server Error' : message;
    res.status(statusCode).json({
      error: publicMessage,
      ...(retryAfterSeconds !== undefined && { retryAfterSeconds }),
    });
    return;
  }

  res.status(statusCode).json({
    success: false,
    error: {
      code,
      message,
      ...(details !== undefined && { details }),
      requestId: String(req.id),
    },
  });
}
