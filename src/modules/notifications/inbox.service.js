/**
 * In-app notifications: stores every push an account is sent (push.provider.js calls
 * `record` before sending) and serves the list the apps show.
 *
 *   GET    /api/notifications                 ?limit=&cursor=&unread=true&role=
 *   GET    /api/notifications/unread-count
 *   PATCH  /api/notifications/:id/read        { read?: boolean }
 *   POST   /api/notifications/read-all        { role? }
 *   DELETE /api/notifications/:id
 *
 * Pagination is by cursor (the id of the last notification of the previous page). The list is
 * read newest first from the account's own subcollection; the `unread` and `role` filters are
 * applied while reading (no composite index), scanning at most MAX_SCAN notifications per
 * request: a page can then come back shorter than `limit` with `hasMore: true` and a cursor to
 * continue from.
 */
import { Timestamp } from 'firebase-admin/firestore';

import { config } from '#src/config/index.js';
import { BadRequestError, NotFoundError } from '#src/core/errors/index.js';
import { logger } from '#src/core/logger.js';

import { inboxRepository } from './inbox.repository.js';
import { RECIPIENT_ROLES, inboxItemView } from './inbox.model.js';
import { toDataPayload } from './push-data.js';

export const MAX_SCAN = 500;
const FILTERED_CHUNK = 100;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Events that are never stored (the test push). */
const NOT_STORED = new Set(['test']);

/** The role a push recipient is for: explicit, else owner app for kind 'owner', else user. */
export const roleOf = (to = {}) =>
  RECIPIENT_ROLES.includes(to.role) ? to.role : to.kind === 'owner' ? 'owner' : 'user';

export const inboxService = {
  /** Whether this push is stored in the account's notification list. */
  stores(event) {
    return config.notifications.inbox.enabled && !NOT_STORED.has(event);
  },

  /**
   * Stores a notification for `uid`. Never throws (a failure is logged and the push still goes
   * out). @returns {Promise<string | null>} the notification id
   */
  async record(uid, { role, event, title, body, data = {}, ref = {} }, { log = logger, now } = {}) {
    if (!uid || !this.stores(event)) return null;
    try {
      const days = config.notifications.inbox.retentionDays;
      const at = now ?? new Date();
      return await inboxRepository.create(uid, {
        recipientUid: uid,
        recipientRole: RECIPIENT_ROLES.includes(role) ? role : 'user',
        type: event,
        title: String(title ?? '').slice(0, 200),
        body: String(body ?? '').slice(0, 1000),
        screen: typeof data.screen === 'string' ? data.screen : null,
        data: toDataPayload(data),
        ref: toDataPayload(ref),
        expireAt: days > 0 ? Timestamp.fromDate(new Date(at.getTime() + days * DAY_MS)) : null,
      });
    } catch (err) {
      log.warn({ err, event }, 'Could not store the in-app notification');
      return null;
    }
  },

  /**
   * One page of the caller's notifications, newest first.
   * @param {{ limit: number, cursor?: string, unread?: boolean, role?: string }} query
   */
  async list(uid, { limit, cursor = null, unread = false, role = null }) {
    const filtered = unread || Boolean(role);
    const keep = (n) => (!unread || !n.read) && (!role || (n.recipientRole ?? 'user') === role);
    const page = [];
    let after = cursor;
    let scanned = 0;
    let hasMore = false;
    let lastScanned = null;

    // Reads newest first, chunk by chunk, until the page is full, the list ends or MAX_SCAN
    // notifications were read. hasMore is only set when an unread item is left behind.
    scan: for (;;) {
      const size = filtered ? FILTERED_CHUNK : limit + 1;
      const chunk = await inboxRepository.listChunk(uid, { afterId: after, limit: size });
      if (!chunk.cursorFound) {
        throw new BadRequestError('cursor is not a notification of this account');
      }
      for (const item of chunk.items) {
        if (page.length === limit || scanned >= MAX_SCAN) {
          hasMore = true;
          break scan;
        }
        scanned += 1;
        lastScanned = item.id;
        if (keep(item)) page.push(item);
      }
      if (chunk.items.length < size) break; // the end of the list
      after = lastScanned;
    }

    const nextCursor = hasMore ? lastScanned : null;
    const [unreadCount, total] = await Promise.all([
      inboxRepository.unreadCount(uid),
      role ? null : unread ? null : inboxRepository.count(uid),
    ]);
    return {
      notifications: page.map(inboxItemView),
      meta: {
        limit,
        cursor,
        nextCursor,
        hasMore,
        unreadCount,
        total: unread && !role ? unreadCount : total,
      },
    };
  },

  async unreadCount(uid) {
    return { unreadCount: await inboxRepository.unreadCount(uid) };
  },

  async setRead(uid, id, read = true) {
    const item = await inboxRepository.setRead(uid, id, read);
    if (!item) throw new NotFoundError('Notification not found');
    return {
      notification: inboxItemView(item),
      unreadCount: await inboxRepository.unreadCount(uid),
    };
  },

  async markAllRead(uid, { role = null } = {}) {
    const updated = await inboxRepository.markAllRead(
      uid,
      role ? (n) => (n.recipientRole ?? 'user') === role : undefined,
    );
    return { updated, unreadCount: await inboxRepository.unreadCount(uid) };
  },

  async remove(uid, id) {
    if (!(await inboxRepository.remove(uid, id))) throw new NotFoundError('Notification not found');
    return { deleted: true, unreadCount: await inboxRepository.unreadCount(uid) };
  },
};
