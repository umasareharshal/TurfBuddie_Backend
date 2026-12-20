/**
 * Account deletion requests: `accountDeletionRequests/{requestId}`, one document per request.
 *
 *   pending --admin processes--> processed   (account deactivated: Firebase account disabled,
 *      |                                       sessions revoked, users/{uid} marked deactivated)
 *      |--admin rejects (with a note)--> rejected
 *      \--the user withdraws it--> cancelled
 *
 * A user has at most one pending request (asking again returns it). Nothing is deleted: the
 * account is locked and its bookings, payments and ledger entries stay for the records.
 * An admin can reactivate a deactivated account (POST /api/admin/accounts/:uid/reactivate);
 * the request then records `reactivatedAt` / `reactivatedBy`.
 */
import { z } from 'zod';

import { fields } from '#src/core/db/fields.js';

export const DELETION_REQUEST_STATUS = Object.freeze({
  PENDING: 'pending',
  PROCESSED: 'processed',
  REJECTED: 'rejected',
  CANCELLED: 'cancelled',
});

/** Roles that may ask for their account to be deleted in the app. */
export const DELETABLE_ROLES = Object.freeze(['user', 'coach']);

const readSchema = z.object({
  uid: fields.string(),
  role: fields.lower(),
  name: fields.string(),
  email: fields.string(),
  phone: fields.string(),
  reason: fields.string(),
  status: fields.lower(),
  requestedAt: fields.date(),
  processedAt: fields.date(),
  processedBy: fields.string(),
  adminNote: fields.string(),
  authDisabled: fields.boolean(),
  sessionsRevokedAt: fields.date(),
  cancelledAt: fields.date(),
  reactivatedAt: fields.date(),
  reactivatedBy: fields.string(),
  createdAt: fields.date(),
  updatedAt: fields.date(),
});

export const normalizeDeletionRequest = (data) => readSchema.parse(data);

const writeFields = {
  uid: z.string().min(1),
  role: z.enum(['user', 'coach', 'owner', 'admin']),
  name: z.string().max(120).nullable(),
  email: z.string().max(200).nullable(),
  phone: z.string().max(20).nullable(),
  reason: z.string().max(500).nullable(),
  status: z.enum(Object.values(DELETION_REQUEST_STATUS)),
  requestedAt: z.date(),
  processedAt: z.date().nullable(),
  processedBy: z.string().min(1).nullable(),
  adminNote: z.string().max(500).nullable(),
  /** Whether the Firebase account was disabled (false: it no longer existed). */
  authDisabled: z.boolean().nullable(),
  sessionsRevokedAt: z.date().nullable(),
  cancelledAt: z.date().nullable(),
  reactivatedAt: z.date().nullable(),
  reactivatedBy: z.string().min(1).nullable(),
};

export const deletionRequestWriteSchema = z.object(writeFields).strict();
export const deletionRequestUpdateSchema = z.object(writeFields).partial().strict();

const iso = (d) => (d ? d.toISOString() : null);

/** What the user sees of their own request. */
export const ownRequestView = (r) =>
  r && {
    id: r.id,
    status: r.status,
    reason: r.reason ?? null,
    requestedAt: iso(r.requestedAt),
    processedAt: iso(r.processedAt),
    cancelledAt: iso(r.cancelledAt),
    // Shown only for a rejected request (why the account was kept).
    adminNote: r.status === DELETION_REQUEST_STATUS.REJECTED ? (r.adminNote ?? null) : null,
    canCancel: r.status === DELETION_REQUEST_STATUS.PENDING,
  };

export const adminRequestView = (r) => ({
  id: r.id,
  uid: r.uid,
  role: r.role,
  name: r.name ?? null,
  email: r.email ?? null,
  phone: r.phone ?? null,
  reason: r.reason ?? null,
  status: r.status,
  requestedAt: iso(r.requestedAt),
  processedAt: iso(r.processedAt),
  processedBy: r.processedBy ?? null,
  adminNote: r.adminNote ?? null,
  authDisabled: r.authDisabled ?? null,
  sessionsRevokedAt: iso(r.sessionsRevokedAt),
  cancelledAt: iso(r.cancelledAt),
  reactivatedAt: iso(r.reactivatedAt),
  reactivatedBy: r.reactivatedBy ?? null,
  updatedAt: iso(r.updatedAt),
});
