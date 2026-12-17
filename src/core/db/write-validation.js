import { z } from 'zod';

import { AppError } from '#src/core/errors/index.js';

/**
 * Raised when code tries to write a document in the wrong shape. This is a bug in our code,
 * not bad user input (requests are validated earlier), so it maps to HTTP 500.
 */
export class InvalidWriteError extends AppError {
  constructor(label, details) {
    super(`Refused to write invalid ${label} document`, 500, 'INVALID_WRITE', details);
  }
}

/**
 * Validates data against a module's write schema before it is sent to Firestore.
 * @template T
 * @param {z.ZodType<T>} schema
 * @param {unknown} data
 * @param {string} label e.g. "booking"
 * @returns {T}
 */
export function validateWrite(schema, data, label) {
  const result = schema.safeParse(data);
  if (!result.success) throw new InvalidWriteError(label, z.flattenError(result.error));
  return result.data;
}
