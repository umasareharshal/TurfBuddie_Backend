import { z } from 'zod';

import { fields } from '#src/core/db/fields.js';

export const LOYALTY_TYPE = Object.freeze({ CREDIT: 'credit', DEBIT: 'debit' });

const historyReadSchema = z.object({
  userId: fields.string(),
  amount: fields.number(),
  type: fields.lower(),
  reason: fields.string(),
  timestamp: fields.date(),
  transactionId: fields.string(),
  context: fields.map(), // e.g. { referralId }
});

export const normalizeLoyaltyHistory = (data) => historyReadSchema.parse(data);

export const loyaltyHistoryWriteSchema = z
  .object({
    userId: z.string().min(1),
    amount: z.number().positive(),
    type: z.enum(Object.values(LOYALTY_TYPE)),
    reason: z.string().trim().min(1),
    transactionId: z.string().optional(),
    context: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();
