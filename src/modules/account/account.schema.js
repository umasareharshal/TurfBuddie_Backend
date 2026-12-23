import { z } from 'zod';

import { DELETION_REQUEST_STATUS } from './account-deletion.model.js';

const optionalNote = (label) =>
  z
    .string()
    .trim()
    .max(500, `${label} must be at most 500 characters`)
    .optional()
    .transform((v) => v || undefined);

/** A body that may be left out (Express 5 leaves `req.body` undefined then). */
const optionalBody = (shape) => z.preprocess((v) => v ?? {}, z.object(shape).strict());

/** POST /api/account/deletion-request { reason? } */
export const deletionRequestBody = optionalBody({ reason: optionalNote('Reason') });

/** GET /api/admin/accounts/deletion-requests?status= */
export const deletionRequestsQuery = z.object({
  status: z.preprocess(
    (v) => (v === '' ? undefined : v),
    z
      .enum(Object.values(DELETION_REQUEST_STATUS), {
        error: `status must be one of: ${Object.values(DELETION_REQUEST_STATUS).join(', ')}`,
      })
      .optional(),
  ),
});

export const requestIdParams = z.object({ requestId: z.string().trim().min(1).max(128) });
export const accountUidParams = z.object({ uid: z.string().trim().min(1).max(128) });

/** POST .../:requestId/process { note? } */
export const processRequestBody = optionalBody({ note: optionalNote('Note') });

/** POST .../:requestId/reject { note } (shown to the user) */
export const rejectRequestBody = z
  .object({
    note: z
      .string({ error: 'Enter why the account is kept' })
      .trim()
      .min(3, 'Enter why the account is kept')
      .max(500, 'Note must be at most 500 characters'),
  })
  .strict();

/** POST /api/admin/accounts/:uid/reactivate { note? } */
export const reactivateBody = optionalBody({ note: optionalNote('Note') });
