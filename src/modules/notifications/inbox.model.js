/**
 * One in-app notification (notificationInbox/{uid}/items/{id}). Every push the backend sends to
 * an account is stored here first, whether or not the account has a device, so the apps can
 * list them, show the unread badge and open the right screen.
 *
 *   recipientUid    the account
 *   recipientRole   user | owner | coach | admin (which app / side it is for)
 *   type            the event, e.g. booking_confirmed (= the push's data.type)
 *   title, body     as pushed
 *   screen          the screen to open (data.screen)
 *   data            the push data (string values: ids for that screen)
 *   ref             ids the event is about (orderId, trialId, ...), for support
 *   read, readAt    read state (PATCH /api/notifications/:id/read)
 *   createdAt       when it was sent
 *   expireAt        when a Firestore TTL policy may delete it (NOTIFICATION_RETENTION_DAYS)
 */
import { z } from 'zod';

import { toIsoString } from '#src/core/db/dates.js';
import { fields } from '#src/core/db/fields.js';

export const RECIPIENT_ROLES = Object.freeze(['user', 'owner', 'coach', 'admin']);

const itemReadSchema = z.object({
  recipientUid: fields.string(),
  recipientRole: fields.lower(),
  type: fields.string(),
  title: fields.string(),
  body: fields.string(),
  screen: fields.string(),
  data: fields.map(),
  ref: fields.map(),
  read: fields.boolean(),
  readAt: fields.date(),
  createdAt: fields.date(),
  expireAt: fields.date(),
});

export const normalizeInboxItem = (data) => {
  const item = itemReadSchema.parse(data ?? {});
  return { ...item, read: item.read === true, data: item.data ?? {}, ref: item.ref ?? {} };
};

/** What the apps get for one notification. */
export const inboxItemView = (item) => ({
  id: item.id,
  type: item.type,
  role: item.recipientRole ?? 'user',
  title: item.title,
  body: item.body,
  screen: item.screen ?? null,
  data: item.data,
  read: item.read,
  readAt: toIsoString(item.readAt),
  createdAt: toIsoString(item.createdAt),
});
