/**
 * Per-IP rate limits for sensitive endpoints (login codes, later payments).
 * In-memory store: limits apply per server instance. Move to a shared store (e.g. Redis)
 * when the API runs on several instances.
 * Behind a load balancer set TRUST_PROXY=true so the client IP (not the proxy's) is used.
 */
import { rateLimit } from 'express-rate-limit';

import { config } from '#src/config/index.js';
import { TooManyRequestsError } from '#src/core/errors/index.js';

/**
 * @param {{ windowMs: number, limit: number, message?: string, enabled?: boolean }} options
 *   enabled: defaults to off in tests (they send many requests from one IP)
 */
export function ipRateLimit({
  windowMs,
  limit,
  message = 'Too many requests. Please try again shortly.',
  enabled = !config.isTest,
}) {
  return rateLimit({
    windowMs,
    limit,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    skip: () => !enabled,
    handler: (req, _res, next) => {
      const resetTime = req.rateLimit?.resetTime?.getTime?.() ?? Date.now() + windowMs;
      const retryAfterSeconds = Math.max(1, Math.ceil((resetTime - Date.now()) / 1000));
      next(new TooManyRequestsError(message, retryAfterSeconds));
    },
  });
}
