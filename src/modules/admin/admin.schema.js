import { z } from 'zod';

const optionalText = z
  .string()
  .trim()
  .max(200)
  .optional()
  .transform((v) => v || undefined);

/** POST /api/admin/owners (same rules and messages as the old route). */
export const createOwnerBody = z.object({
  name: z.string().trim().min(2, 'Name must be at least 2 characters').max(100),
  email: z.email('Enter a valid email').transform((v) => v.trim().toLowerCase()),
  password: z.string().min(6, 'Password must be at least 6 characters').max(128),
  mobile: optionalText,
  area: optionalText,
  city: optionalText,
  state: optionalText,
  pincode: optionalText,
  turfIds: z.array(z.string().min(1)).max(50).optional().default([]),
});

export const uidParams = z.object({ uid: z.string().trim().min(1) });

export const resetPasswordBody = z.object({
  password: z.string().min(6, 'Password must be at least 6 characters').max(128),
});
