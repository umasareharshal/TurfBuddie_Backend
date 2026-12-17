/**
 * API keys for the v1 partner API. A key is `tb_v1_` + 32 random bytes (base64url). The
 * server only stores SHA-256 hashes (V1_API_KEYS), so a leaked env file or log does not
 * reveal usable keys.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

export const KEY_PREFIX = 'tb_v1_';

export const generateApiKey = () => `${KEY_PREFIX}${randomBytes(32).toString('base64url')}`;

export const hashApiKey = (key) => createHash('sha256').update(String(key)).digest('hex');

/** Constant-time comparison of two hex digests of equal length. */
export function hexDigestsEqual(a, b) {
  const left = Buffer.from(String(a), 'hex');
  const right = Buffer.from(String(b), 'hex');
  return left.length === right.length && left.length > 0 && timingSafeEqual(left, right);
}

/** Constant-time comparison of two strings of any length (compares their hashes). */
export const stringsEqual = (a, b) => hexDigestsEqual(hashApiKey(a), hashApiKey(b));

/** "tb_v1_Qm9…k3" for logs. */
export const maskKey = (key) => {
  const str = String(key ?? '');
  return str.length > 12 ? `${str.slice(0, 9)}…${str.slice(-2)}` : '***';
};
