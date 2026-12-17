/**
 * HMAC-SHA256 signature check for webhooks: the sender signs the raw request body with a
 * shared secret and sends the hex digest in a header. Compared in constant time.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

import express from 'express';

import { AppError, BadRequestError } from '#src/core/errors/index.js';

export function signBody(rawBody, secret) {
  return createHmac('sha256', secret).update(rawBody).digest('hex');
}

function safeEqualHex(a, b) {
  const left = Buffer.from(String(a), 'utf8');
  const right = Buffer.from(String(b), 'utf8');
  return left.length === right.length && timingSafeEqual(left, right);
}

// Captures the body as bytes when the sender did not use Content-Type: application/json
// (the global JSON parser already keeps `req.rawBody` for JSON requests).
const captureRawBody = express.raw({ type: () => true, limit: '1mb' });

/**
 * @param {{ header: string, secret: () => string | undefined, invalidMessage?: string }} options
 *   `secret` is a function so a missing secret is reported per request instead of at boot.
 */
export function verifyWebhookSignature({ header, secret, invalidMessage = 'Invalid Signature' }) {
  const check = (req, _res, next) => {
    const key = secret();
    if (!key) throw new AppError('Webhook secret is not configured', 500, 'CONFIG_ERROR');

    const raw = req.rawBody ?? (Buffer.isBuffer(req.body) ? req.body : null);
    const received = req.headers[header.toLowerCase()];
    if (!raw || typeof received !== 'string' || !safeEqualHex(received, signBody(raw, key))) {
      throw new BadRequestError(invalidMessage);
    }

    if (Buffer.isBuffer(req.body)) {
      try {
        req.body = JSON.parse(raw.toString('utf8'));
      } catch {
        throw new BadRequestError('Body must be JSON');
      }
    }
    req.rawBody = raw;
    next();
  };
  return [captureRawBody, check];
}
