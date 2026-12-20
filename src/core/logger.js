/**
 * Application logger (pino).
 *
 * LOG_FORMAT=text (default): one readable line per entry, e.g.
 *   2026-11-28 00:31:05.123 +05:30  INFO  [<requestId>] GET /api/turfs/browse 200 12ms
 * LOG_FORMAT=json: one JSON object per line, for log tools that parse JSON.
 *
 * Severity levels (LOG_LEVEL sets the minimum that is written):
 *   fatal  the process cannot continue (startup failure, crash)
 *   error  a request or job failed and needs attention (5xx, failed refund)
 *   warn   something unexpected that was handled (4xx, retries, fallbacks, config gaps)
 *   info   normal milestones (server started, request completed, payment confirmed)
 *   debug  details for local troubleshooting
 *   trace  very verbose diagnostics
 *
 * Usage: logger.info({ paymentId }, 'Payment confirmed'). Put data in the first argument,
 * keep the message a short constant sentence; never interpolate objects into the message.
 */
import pino from 'pino';

import { config } from '#src/config/index.js';

import { formatLogRecord } from './log-format.js';

const REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'res.headers["set-cookie"]',
  '*.password',
  '*.otp',
  '*.token',
  '*.idToken',
  '*.customToken',
  '*.signature',
];

const useColors =
  config.log.colors === 'true' || (config.log.colors === 'auto' && Boolean(process.stdout.isTTY));

/** Synchronous stream that turns each JSON line from pino into a text line on stdout. */
const textStream = {
  write(line) {
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      process.stdout.write(line);
      return;
    }
    process.stdout.write(
      formatLogRecord(record, { colors: useColors, timeZone: config.log.timeZone }),
    );
  },
};

const options = {
  level: config.log.level,
  base:
    config.log.format === 'json'
      ? {
          service: 'turf-backend',
          env: config.env,
          ...(config.deployEnv && { deployment: config.deployEnv }),
        }
      : null,
  redact: { paths: REDACT_PATHS, censor: '[REDACTED]' },
  ...(config.log.format === 'json' && {
    // Readable level names and ISO timestamps for log tools.
    formatters: { level: (label) => ({ level: label }) },
    timestamp: pino.stdTimeFunctions.isoTime,
  }),
};

export const logger = config.log.format === 'json' ? pino(options) : pino(options, textStream);
