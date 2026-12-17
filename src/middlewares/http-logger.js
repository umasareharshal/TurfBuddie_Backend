import { randomUUID } from 'node:crypto';

import { pinoHttp } from 'pino-http';

import { logger } from '#src/core/logger.js';

const REQUEST_ID_HEADER = 'x-request-id';

/**
 * Logs one line per request and attaches a request id (`req.id`, `req.log`) for tracing:
 *   INFO  [<requestId>] GET /api/turfs/browse 200 12ms uid=<uid>
 * Headers, bodies and query strings are not logged (they can hold tokens and personal data).
 */
export const httpLogger = pinoHttp({
  logger,
  genReqId: (req, res) => {
    const incoming = req.headers[REQUEST_ID_HEADER];
    const id =
      typeof incoming === 'string' && /^[\w.-]{1,100}$/.test(incoming) ? incoming : randomUUID();
    res.setHeader(REQUEST_ID_HEADER, id);
    return id;
  },
  customLogLevel: (_req, res, err) => {
    if (err || res.statusCode >= 500) return 'error';
    if (res.statusCode >= 400) return 'warn';
    return 'info';
  },
  customSuccessMessage: (req, res, responseTime) =>
    `${req.method} ${pathOf(req)} ${res.statusCode} ${Math.round(responseTime)}ms`,
  customErrorMessage: (req, res, _err, responseTime) =>
    `${req.method} ${pathOf(req)} ${res.statusCode} ${Math.round(responseTime)}ms`,
  // 4xx: the error code and reason set by the error handler, on the same line.
  customSuccessObject: (_req, res, value) => ({ ...value, ...res.locals?.logError }),
  // Only what the summary line needs; the raw request stays available for `uid`.
  serializers: {
    req: (req) => ({
      id: req.id,
      method: req.method,
      path: pathOf(req.raw ?? req),
      ...(req.raw?.auth?.uid && { uid: req.raw.auth.uid }),
    }),
    res: (res) => ({ statusCode: res.statusCode }),
  },
  autoLogging: {
    ignore: (req) => req.url === '/health',
  },
});

/** Path without the query string (queries can hold phone numbers or emails). */
function pathOf(req) {
  return String(req.originalUrl ?? req.url ?? '').split('?')[0];
}
