import { z } from 'zod';

const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'date must be YYYY-MM-DD');

export const venueIdParams = z.object({ venueId: z.string().trim().min(1) });

export const venuesQuery = z.object({
  city: z.string().trim().max(100).optional(),
  search: z.string().trim().max(100).optional(),
});

export const dateQuery = z.object({ date: ymd.optional() });

const MISSING_BOOK_FIELDS = 'Missing required fields: slot_id, customer_name, customer_phone, date';

export const bookBody = z.object({
  slot_id: z.coerce.number({ error: MISSING_BOOK_FIELDS }).int().min(1).max(15),
  customer_name: z
    .string({ error: MISSING_BOOK_FIELDS })
    .trim()
    .min(1, MISSING_BOOK_FIELDS)
    .max(80),
  customer_phone: z
    .string({ error: MISSING_BOOK_FIELDS })
    .trim()
    .refine(
      (v) => v.replace(/\D/g, '').length >= 10,
      'customer_phone must be a valid phone number',
    ),
  date: z
    .string({ error: MISSING_BOOK_FIELDS })
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'date must be YYYY-MM-DD'),
});

export const playerBookingsQuery = z.object({
  phone: z
    .string({ error: 'phone query param is required' })
    .trim()
    .min(1, 'phone query param is required'),
});

/** Owner identity: email + the owner's WhatsApp number (must match the account). */
const ownerIdentity = {
  email: z.email({ error: 'email is required' }),
  owner_phone: z
    .string({ error: 'owner_phone is required' })
    .trim()
    .refine((v) => v.replace(/\D/g, '').length >= 10, 'owner_phone is required'),
};

export const ownerQuery = z.object({ ...ownerIdentity, date: ymd.optional() });

export const verifyOwnerBody = z.object(ownerIdentity);

export const toggleBody = z.object({
  ...ownerIdentity,
  time: z.string({ error: "Required: time, action ('block'|'unblock')" }).trim().min(1),
  action: z.enum(['block', 'unblock'], { error: "Required: time, action ('block'|'unblock')" }),
  date: ymd.optional(),
});
