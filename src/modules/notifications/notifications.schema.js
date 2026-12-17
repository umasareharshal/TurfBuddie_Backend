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
      .enum(['player', 'owner', 'coach'], { error: 'app must be player, owner or coach' })
      .optional(),
  })
  .strict();

/** DELETE /api/notifications/push-tokens */
export const unregisterPushTokenBody = z.object({ token }).strict();
