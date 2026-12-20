import { z } from 'zod';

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
const role = z.enum(['user', 'owner', 'coach', 'admin'], {
  error: 'role must be user, owner, coach or admin',
});

/** GET /api/notifications */
export const listNotificationsQuery = z.object({
  limit: z.preprocess(blank, z.coerce.number().int().min(1).max(100).default(20)),
  // The id of the last notification of the previous page (meta.nextCursor).
  cursor: z.preprocess(blank, z.string().trim().min(1).max(128).optional()),
  unread: z.preprocess(blank, z.stringbool().default(false)),
  role: z.preprocess(blank, role.optional()),
});

export const notificationIdParams = z.object({
  notificationId: z.string().trim().min(1).max(128),
});

/** PATCH /api/notifications/:notificationId/read (no body = read) */
export const markReadBody = z
  .object({ read: z.boolean({ error: 'read must be true or false' }).default(true) })
  .strict()
  .default({ read: true });

/** POST /api/notifications/read-all */
export const markAllReadBody = z.object({ role: role.optional() }).strict().default({});
