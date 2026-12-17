/**
 * Creates an API key for the v1 partner API.
 *
 *   npm run v1:new-key -- --name hellotick-bot
 *
 * Prints the key ONCE (give it to the partner, keep a copy in your password manager) and the
 * `name:hash` entry to add to V1_API_KEYS. The server only stores the hash.
 * Use a separate key per environment (DEV / production).
 */
/* eslint-disable no-console */
import { parseArgs } from 'node:util';

import { generateApiKey, hashApiKey } from '../src/modules/v1/v1-keys.js';

const { values } = parseArgs({ options: { name: { type: 'string' } } });
const name = values.name?.trim();
if (!name || !/^[A-Za-z0-9._-]{1,60}$/.test(name)) {
  console.error('Usage: npm run v1:new-key -- --name <client-name>   (letters, digits, . _ -)');
  process.exit(1);
}

const key = generateApiKey();
console.log(`
API key for "${name}" (shown once: give it to the partner, store it in your password manager):
  ${key}

The partner sends it as:  Authorization: Bearer ${key.slice(0, 9)}…

Add this entry to V1_API_KEYS (comma-separated) in the environment it is for, then restart:
  ${name}:${hashApiKey(key)}
`);
