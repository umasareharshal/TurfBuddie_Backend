import { z } from 'zod';

import { ValidationError } from '#src/core/errors/index.js';

const REQUEST_PARTS = ['params', 'query', 'body'];

/**
 * Validates and coerces `req.body`, `req.query` and `req.params` with Zod schemas.
 * Handlers after this middleware receive the parsed (cleaned, defaulted) values.
 *
 * @param {{ body?: z.ZodType, query?: z.ZodType, params?: z.ZodType }} schemas
 * @param {{ message?: string, firstIssueMessage?: boolean }} [options]
 *   message: error message sent to the client (migrated routes use their old message,
 *   e.g. "Missing turfId or date parameter");
 *   firstIssueMessage: send the first schema issue's own message instead (e.g. "Enter a
 *   valid email"), falling back to `message`
 * @returns {import('express').RequestHandler}
 */
export function validate(
  schemas,
  { message = 'Request validation failed', firstIssueMessage = false } = {},
) {
  return (req, _res, next) => {
    const issues = {};
    let firstMessage = null;

    for (const part of REQUEST_PARTS) {
      const schema = schemas[part];
      if (!schema) continue;

      const result = schema.safeParse(req[part]);
      if (!result.success) {
        issues[part] = z.flattenError(result.error);
        firstMessage ??= result.error.issues[0]?.message ?? null;
        continue;
      }

      if (part === 'query') {
        // `req.query` is a getter in Express 5, so it has to be redefined instead of assigned.
        Object.defineProperty(req, 'query', {
          value: result.data,
          writable: true,
          configurable: true,
          enumerable: true,
        });
      } else {
        req[part] = result.data;
      }
    }

    if (Object.keys(issues).length > 0) {
      next(new ValidationError((firstIssueMessage && firstMessage) || message, issues));
      return;
    }
    next();
  };
}
