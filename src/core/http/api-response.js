/**
 * Response helpers so every endpoint returns the same shape:
 *   success: { success: true, data, meta? }
 *   error:   { success: false, error: { code, message, details?, requestId } }  (see error-handler)
 */

/**
 * @param {import('express').Response} res
 * @param {unknown} data
 * @param {number} [statusCode=200]
 * @param {Record<string, unknown>} [meta] e.g. pagination info
 */
export function sendSuccess(res, data, statusCode = 200, meta = undefined) {
  const body = meta ? { success: true, data, meta } : { success: true, data };
  return res.status(statusCode).json(body);
}

/** @param {import('express').Response} res @param {unknown} data */
export function sendCreated(res, data) {
  return sendSuccess(res, data, 201);
}

/** @param {import('express').Response} res */
export function sendNoContent(res) {
  return res.status(204).end();
}
