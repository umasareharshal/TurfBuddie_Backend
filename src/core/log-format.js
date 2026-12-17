/**
 * Turns one pino log record into one readable line (plus indented lines for error stacks and
 * multi-line values). Raw objects are never printed: nested fields become dotted keys.
 *
 *   2026-11-28 00:31:05.123 +05:30  INFO  [3f2a9c1e-...] GET /api/turfs/browse 200 12ms uid=abc
 *   2026-11-28 00:31:07.004 +05:30  WARN  Payment refunded paymentId=pay_123 reason="slot taken"
 *   2026-11-28 00:31:09.950 +05:30  ERROR [7b1c...] Chatbot failed from=+91******0150
 *       TypeError: Cannot read properties of undefined (reading 'id')
 *           at chatbot.respond (src/modules/whatsapp/chatbot.js:88:21)
 */

export const LEVELS = Object.freeze({
  10: 'TRACE',
  20: 'DEBUG',
  30: 'INFO',
  40: 'WARN',
  50: 'ERROR',
  60: 'FATAL',
});

const COLORS = {
  TRACE: '\x1b[90m', // grey
  DEBUG: '\x1b[36m', // cyan
  INFO: '\x1b[32m', // green
  WARN: '\x1b[33m', // yellow
  ERROR: '\x1b[31m', // red
  FATAL: '\x1b[41m\x1b[97m', // white on red
};
const DIM = '\x1b[2m';
const RESET = '\x1b[0m';

/** Record keys shown in the line itself (or not at all), never as key=value. */
const RESERVED = new Set([
  'level',
  'time',
  'pid',
  'hostname',
  'msg',
  'reqId',
  'req',
  'res',
  'responseTime',
  'err',
]);

const MAX_VALUE = 300;
const MAX_DEPTH = 3;

const formatters = new Map();

/** "2026-11-28 00:31:05.123 +05:30" in the given IANA timezone. */
export function formatTimestamp(epochMs, timeZone) {
  let fmt = formatters.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-GB', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
      timeZoneName: 'longOffset',
    });
    formatters.set(timeZone, fmt);
  }
  const date = new Date(epochMs);
  const p = Object.fromEntries(fmt.formatToParts(date).map((x) => [x.type, x.value]));
  const ms = String(date.getUTCMilliseconds()).padStart(3, '0');
  const offset = p.timeZoneName === 'GMT' ? '+00:00' : p.timeZoneName.replace('GMT', '');
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}.${ms} ${offset}`;
}

const truncate = (s) =>
  s.length > MAX_VALUE ? `${s.slice(0, MAX_VALUE)}…(+${s.length - MAX_VALUE})` : s;

/** A value as text: plain when safe, quoted when it has spaces, quotes or "=". */
function scalar(value) {
  if (value === null || value === undefined) return String(value);
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string') {
    const s = truncate(value);
    return s === '' || /[\s"=]/.test(s) ? `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"` : s;
  }
  return truncate(String(value));
}

/** Flattens nested objects into [dotted.key, value] pairs; multi-line strings go to `blocks`. */
function flatten(key, value, depth, pairs, blocks) {
  if (typeof value === 'string' && value.includes('\n')) {
    blocks.push([key, value]);
    return;
  }
  if (Array.isArray(value)) {
    if (value.every((v) => v === null || typeof v !== 'object')) {
      pairs.push([key, `[${value.map((v) => scalar(v)).join(',')}]`]);
    } else {
      pairs.push([key, `[${value.length} items]`]);
    }
    return;
  }
  if (value && typeof value === 'object' && !(value instanceof Date)) {
    const entries = Object.entries(value);
    if (!entries.length) return pairs.push([key, '{}']);
    if (depth >= MAX_DEPTH) return pairs.push([key, '{…}']);
    for (const [k, v] of entries) flatten(`${key}.${k}`, v, depth + 1, pairs, blocks);
    return;
  }
  pairs.push([key, scalar(value)]);
}

function errorLines(err, withStack) {
  if (!err || typeof err !== 'object') return [];
  const extras = ['code', 'statusCode']
    .filter((k) => err[k] !== undefined)
    .map((k) => `${k}=${scalar(err[k])}`);
  const head = `${err.type || 'Error'}: ${err.message ?? ''}${extras.length ? ` (${extras.join(' ')})` : ''}`;
  if (!withStack || !err.stack) return [head];
  const stack = String(err.stack).split('\n').slice(1); // first line repeats the message
  return [head, ...stack.map((line) => `    ${line.trim()}`)];
}

/**
 * @param {Record<string, unknown>} record pino record (parsed)
 * @param {{ colors?: boolean, timeZone?: string }} [options]
 * @returns {string} text ending with a newline
 */
export function formatLogRecord(record, { colors = false, timeZone = 'UTC' } = {}) {
  const label = LEVELS[record.level] ?? `L${record.level}`;
  const paint = (code, text) => (colors ? `${code}${text}${RESET}` : text);

  const head = `${paint(DIM, formatTimestamp(record.time ?? Date.now(), timeZone))}  ${paint(COLORS[label] ?? '', label.padEnd(5))}`;
  const parts = [head];
  const reqId = record.reqId ?? record.req?.id;
  if (reqId) parts.push(paint(DIM, `[${reqId}]`));
  if (record.msg !== undefined && record.msg !== '') parts.push(String(record.msg));

  const pairs = [];
  const blocks = [];
  for (const [key, value] of Object.entries(record)) {
    if (!RESERVED.has(key)) flatten(key, value, 1, pairs, blocks);
  }
  if (record.req?.uid) pairs.push(['uid', scalar(record.req.uid)]);
  if (pairs.length) {
    parts.push(pairs.map(([k, v]) => `${paint(DIM, `${k}=`)}${v}`).join(' '));
  }

  const lines = [parts.join(' ')];
  const err = record.err;
  if (err) {
    const errLines = errorLines(err, record.level >= 50 || !err.statusCode);
    if (record.level >= 50 || !err.statusCode) lines.push(...errLines.map((l) => `    ${l}`));
    else lines[0] += ` ${paint(DIM, 'err=')}${scalar(errLines[0])}`;
  }
  for (const [key, text] of blocks) {
    lines.push(`    ${paint(DIM, `${key}:`)}`, ...text.split('\n').map((l) => `      ${l}`));
  }
  return `${lines.join('\n')}\n`;
}
