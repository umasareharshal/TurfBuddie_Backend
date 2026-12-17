import { describe, expect, it } from 'vitest';

import { formatLogRecord, formatTimestamp } from '#src/core/log-format.js';

// 2026-11-28 08:08:56.326 UTC
const TIME = Date.UTC(2026, 10, 28, 8, 8, 56, 326);
const fmt = (record) =>
  formatLogRecord({ time: TIME, level: 30, ...record }, { timeZone: 'Asia/Kolkata' });

describe('formatTimestamp', () => {
  it('prints the local time with its offset', () => {
    expect(formatTimestamp(TIME, 'Asia/Kolkata')).toBe('2026-11-28 13:38:56.326 +05:30');
    expect(formatTimestamp(TIME, 'UTC')).toBe('2026-11-28 08:08:56.326 +00:00');
  });
});

describe('formatLogRecord', () => {
  it('prints one line: time, padded level, request id, message, key=value', () => {
    expect(fmt({ reqId: 'abc-1', msg: 'Payment confirmed', paymentId: 'pay_1', amount: 812 })).toBe(
      '2026-11-28 13:38:56.326 +05:30  INFO  [abc-1] Payment confirmed paymentId=pay_1 amount=812\n',
    );
  });

  it('labels every severity', () => {
    const labels = [10, 20, 30, 40, 50, 60].map(
      (level) => fmt({ level, msg: 'x' }).split(/\s+/)[3],
    );
    expect(labels).toEqual(['TRACE', 'DEBUG', 'INFO', 'WARN', 'ERROR', 'FATAL']);
  });

  it('never prints raw objects: nested fields become dotted keys, arrays a list', () => {
    const line = fmt({
      msg: 'Order',
      order: { id: 'o1', notes: { kind: 'booking' } },
      slots: ['6 AM', '7 AM'],
    });
    expect(line).toContain('order.id=o1 order.notes.kind=booking slots=["6 AM","7 AM"]');
    expect(line).not.toMatch(/[{}]/);
  });

  it('quotes values with spaces, truncates very long ones', () => {
    expect(fmt({ msg: 'm', reason: 'slot taken' })).toContain('reason="slot taken"');
    expect(fmt({ msg: 'm', blob: 'x'.repeat(400) })).toContain('…(+100)');
  });

  it('prints multi-line strings as an indented block', () => {
    expect(fmt({ msg: 'WhatsApp message', message: 'Hi\nthere' })).toBe(
      '2026-11-28 13:38:56.326 +05:30  INFO  WhatsApp message\n    message:\n      Hi\n      there\n',
    );
  });

  it('shows the error and stack below errors', () => {
    const out = fmt({
      level: 50,
      msg: 'GET /boom 500 4ms',
      err: {
        type: 'Error',
        message: 'Firestore unavailable',
        stack: 'Error: Firestore unavailable\n    at a (x.js:1:1)',
      },
    });
    expect(out.split('\n')).toEqual([
      '2026-11-28 13:38:56.326 +05:30  ERROR GET /boom 500 4ms',
      '    Error: Firestore unavailable',
      '        at a (x.js:1:1)',
      '',
    ]);
  });

  it('takes the request id and user from the request', () => {
    expect(
      fmt({
        msg: 'GET /x 200 3ms',
        req: { id: 'r-9', method: 'GET', path: '/x', uid: 'u1' },
        responseTime: 3,
      }),
    ).toBe('2026-11-28 13:38:56.326 +05:30  INFO  [r-9] GET /x 200 3ms uid=u1\n');
  });

  it('adds colors only when asked', () => {
    expect(formatLogRecord({ time: TIME, level: 40, msg: 'w' }, { colors: true })).toContain(
      '\x1b[33mWARN',
    );
    expect(fmt({ level: 40, msg: 'w' })).not.toContain('\x1b[');
  });
});
