import { z } from 'zod';

const optionalText = (max) => z.string().trim().max(max).optional();

/** POST /api/auth/profile */
export const createProfileBody = z
  .object({
    name: z.string().trim().min(1).max(80),
    email: z.email().optional(), // only used when the Firebase account has no email
    gender: z.enum(['Male', 'Female', 'Other']).optional(),
    dob: z
      .string()
      .regex(/^\d{2}\/\d{2}\/\d{4}$/, 'DD/MM/YYYY')
      .optional(),
    area: optionalText(100),
    city: optionalText(100),
    state: optionalText(100),
    pincode: z
      .string()
      .regex(/^\d{6}$/, '6 digits')
      .optional(),
  })
  .strict();
