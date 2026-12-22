/**
 * One in-app notification (notificationInbox/{uid}/items/{id}). Every push the backend sends to
 * an account is stored here first, whether or not the account has a device, so the apps can
 * list them, show the unread badge and open the right screen.
 *
 *   recipientId     the account (Firebase Auth uid = the token's uid = the parent doc id)
 *   recipientUid    same (older name, kept for documents written before recipientId)
 *   recipientRole   user | owner | coach | admin (which app / side it is for; the API also
 *                   shows it as user | turf_owner | coach | turf_admin, see APP_ROLE)
 *   type            the event, e.g. booking_confirmed (= the push's data.type)
 *   title, body     as pushed
 *   screen          the screen to open (data.screen)
 *   data            the push data (string values: ids for that screen)
 *   ref             ids the event is about (orderId, trialId, ...), for support
 *   read, isRead    read state, both always written together (PATCH /api/notifications/:id/read);
 *                   queries use `read` (older documents have only that)
 *   readAt          when it was read
 *   pushStatus      pending (stored, push not finished) | sent | partial (some devices failed)
 *                   | failed | skipped (push off, no device)
 *   createdAt       when it was sent (always set: the list is ordered by it)
 *   expireAt        when a Firestore TTL policy may delete it (NOTIFICATION_RETENTION_DAYS)
 */
import { z } from 'zod';

import { toIsoString } from '#src/core/db/dates.js';
import { fields } from '#src/core/db/fields.js';

export const RECIPIENT_ROLES = Object.freeze(['user', 'owner', 'coach', 'admin']);

/** Stored role -> the role name the apps use (and the API accepts as an alias). */
export const APP_ROLE = Object.freeze({
  user: 'user',
  owner: 'turf_owner',
  coach: 'coach',
  admin: 'turf_admin',
});

/** Any accepted role name (stored or app name) -> the stored role. */
export const toStoredRole = (role) =>
  RECIPIENT_ROLES.includes(role)
    ? role
    : (Object.entries(APP_ROLE).find(([, app]) => app === role)?.[0] ?? null);

export const PUSH_STATUS = Object.freeze({
  PENDING: 'pending',
  SENT: 'sent',
  PARTIAL: 'partial',
  FAILED: 'failed',
  SKIPPED: 'skipped',
});

const itemReadSchema = z.object({
  recipientId: fields.string(),
  recipientUid: fields.string(),
  recipientRole: fields.lower(),
  type: fields.string(),
  title: fields.string(),
  body: fields.string(),
  screen: fields.string(),
  data: fields.map(),
  ref: fields.map(),
  read: fields.boolean(),
  isRead: fields.boolean(),
  readAt: fields.date(),
  pushStatus: fields.lower(),
  createdAt: fields.date(),
  expireAt: fields.date(),
});

export const normalizeInboxItem = (data) => {
  const item = itemReadSchema.parse(data ?? {});
  const read = item.read === true || item.isRead === true;
  return {
    ...item,
    recipientId: item.recipientId ?? item.recipientUid ?? null,
    read,
    isRead: read,
    data: item.data ?? {},
    ref: item.ref ?? {},
  };
};

/**
 * What the apps get for one notification. `role` / `read` are the original names; recipientRole
 * (app role names), isRead and metadata are the same values under the documented names.
 */
export const inboxItemView = (item) => {
  const role = item.recipientRole ?? 'user';
  return {
    id: item.id,
    type: item.type,
    recipientId: item.recipientId ?? null,
    recipientRole: APP_ROLE[role] ?? role,
    role,
    title: item.title,
    body: item.body,
    screen: item.screen ?? null,
    data: item.data,
    metadata: item.ref,
    read: item.read,
    isRead: item.read,
    readAt: toIsoString(item.readAt),
    pushStatus: item.pushStatus ?? null,
    createdAt: toIsoString(item.createdAt),
  };
};
