/**
 * Firebase App Check: proves a request comes from the genuine Android app (Play Integrity)
 * or web app (reCAPTCHA), not from a script. Clients send `X-Firebase-AppCheck: <token>`.
 *
 * Mode (APP_CHECK_MODE):
 *   off      no check
 *   monitor  verify and log, but let every request through (rollout phase)
 *   enforce  reject requests without a valid token
 *
 * Not used on webhooks or the v1 partner API: those callers are servers, not our apps.
 */
import { config } from '#src/config/index.js';
import { UnauthorizedError } from '#src/core/errors/index.js';
import { getAdminAppCheck } from '#src/infrastructure/firebase.js';

export const APP_CHECK_HEADER = 'x-firebase-appcheck';

export function appCheck({ mode = config.auth.appCheckMode } = {}) {
  return async (req, _res, next) => {
    if (mode === 'off') return next();

    const token = req.headers[APP_CHECK_HEADER];
    let problem = null;
    if (typeof token !== 'string' || !token) {
      problem = 'missing';
    } else {
      try {
        const result = await getAdminAppCheck().verifyToken(token);
        req.appCheck = { appId: result.appId };
      } catch {
        problem = 'invalid';
      }
    }

    if (!problem) return next();
    if (mode === 'enforce') throw new UnauthorizedError('App verification failed');

    req.log.warn({ appCheck: problem }, 'Request without a valid App Check token (monitor mode)');
    return next();
  };
}
