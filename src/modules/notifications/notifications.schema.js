import { z } from 'zod';

import { toStoredRole } from './inbox.model.js';

/** An FCM registration token: long, no spaces. */
const token = z
  .string({ error: 'token is required' })
  .trim()
  .min(20, 'token does not look like an FCM registration token')
  .max(4096, 'token is too long')
  .regex(/^\S+$/, 'token must not contain spaces');

/** POST /api/notifications/push-tokens */
export const registerPushTokenBody = z
  .object({
    token,
    platform: z.enum(['android', 'ios', 'web'], { error: 'platform must be android, ios or web' }),
    app: z
      .enum(['player', 'owner', 'coach', 'admin'], {
        error: 'app must be player, owner, coach or admin',
      })
      .optional(),
  })
  .strict();

/** DELETE /api/notifications/push-tokens */
export const unregisterPushTokenBody = z.object({ token }).strict();

const blank = (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v);
// Stored names (user, owner, coach, admin) and the app names (turf_owner, turf_admin) are both
// accepted; the service always gets the stored name.
const role = z
  .enum(['user', 'owner', 'coach', 'admin', 'turf_owner', 'turf_admin'], {
    error: 'role must be user, turf_owner (owner), coach or turf_admin (admin)',
  })
  .transform(toStoredRole);

/** GET /api/notifications (`unreadOnly` is an alias of `unread`). */
export const listNotificationsQuery = z
  .object({
    limit: z.preprocess(blank, z.coerce.number().int().min(1).max(100).default(20)),
    // The id of the last notification of the previous page (meta.nextCursor).
    cursor: z.preprocess(blank, z.string().trim().min(1).max(700).optional()),
    unread: z.preprocess(blank, z.stringbool().optional()),
    unreadOnly: z.preprocess(blank, z.stringbool().optional()),
    role: z.preprocess(blank, role.optional()),
  })
  .transform(({ unreadOnly, unread, ...rest }) => ({
    ...rest,
    unread: Boolean(unread ?? unreadOnly ?? false),
  }));

export const notificationIdParams = z.object({
  notificationId: z.string().trim().min(1).max(700),
});

/** PATCH /api/notifications/:notificationId/read (no body = read) */
export const markReadBody = z
  .object({ read: z.boolean({ error: 'read must be true or false' }).default(true) })
  .strict()
  .default({ read: true });

/** POST /api/notifications/read-all */
export const markAllReadBody = z.object({ role: role.optional() }).strict().default({});
