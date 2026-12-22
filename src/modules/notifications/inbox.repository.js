/**
 * The in-app notification list of each account:
 *
 *   notificationInbox/{uid}                       { unreadCount, updatedAt }
 *   notificationInbox/{uid}/items/{notificationId} one notification (see inbox.model.js)
 *
 * One subcollection per account, so every query is on one collection with a single-field
 * order (createdAt) and needs no composite index. The unread counter is changed in the same
 * batch / transaction as the item, so it stays in step with the items.
 */
import { FieldValue, Timestamp } from 'firebase-admin/firestore';

import { COLLECTIONS, SUBCOLLECTIONS, collection } from '#src/infrastructure/collections.js';
import { getDb } from '#src/infrastructure/firebase.js';

import { normalizeInboxItem } from './inbox.model.js';

const inboxRef = (uid) => collection(COLLECTIONS.NOTIFICATION_INBOX).doc(uid);
const items = (uid) => inboxRef(uid).collection(SUBCOLLECTIONS.NOTIFICATION_ITEMS);
const view = (doc) => ({ id: doc.id, ...normalizeInboxItem(doc.data()) });
const BATCH = 400; // under Firestore's 500 writes per batch (items + the counter)

export const inboxRepository = {
  newId: (uid) => items(uid).doc().id,

  /**
   * Stores one notification and counts it as unread, atomically. With an `id` (deterministic,
   * e.g. from the delivery's dedup key) it is idempotent: a retry finds the stored notification
   * and changes nothing, so a push sent again never shows twice or counts twice.
   * @returns {Promise<{ id: string, created: boolean }>}
   */
  async create(uid, data, { id = null } = {}) {
    const doc = { ...data, read: false, isRead: false, readAt: null, createdAt: Timestamp.now() };
    const counter = {
      unreadCount: FieldValue.increment(1),
      updatedAt: FieldValue.serverTimestamp(),
    };
    if (!id) {
      const ref = items(uid).doc();
      const batch = getDb().batch();
      batch.set(ref, doc);
      batch.set(inboxRef(uid), counter, { merge: true });
      await batch.commit();
      return { id: ref.id, created: true };
    }
    const ref = items(uid).doc(id);
    return getDb().runTransaction(async (tx) => {
      if ((await tx.get(ref)).exists) return { id, created: false };
      tx.set(ref, doc);
      tx.set(inboxRef(uid), counter, { merge: true });
      return { id, created: true };
    });
  },

  /** Records how the push of a stored notification went (sent | partial | failed | skipped). */
  async setPushStatus(uid, id, pushStatus) {
    await items(uid).doc(id).update({ pushStatus, pushStatusAt: Timestamp.now() });
  },

  async findById(uid, id) {
    const snap = await items(uid).doc(id).get();
    return snap.exists ? view(snap) : null;
  },

  /**
   * Up to `limit` notifications, newest first, after the notification `afterId` (a cursor).
   * @returns {Promise<{ items: object[], cursorFound: boolean }>}
   */
  async listChunk(uid, { afterId = null, limit }) {
    let query = items(uid).orderBy('createdAt', 'desc').limit(limit);
    if (afterId) {
      const after = await items(uid).doc(afterId).get();
      if (!after.exists) return { items: [], cursorFound: false };
      query = query.startAfter(after);
    }
    return { items: (await query.get()).docs.map(view), cursorFound: true };
  },

  /** Number of notifications of the account (count aggregation: one read per 1000). */
  async count(uid) {
    const snap = await items(uid).count().get();
    return snap.data().count;
  },

  async unreadCount(uid) {
    const snap = await inboxRef(uid).get();
    return Math.max(0, Number(snap.exists ? snap.data().unreadCount : 0) || 0);
  },

  /**
   * Marks one notification read (or unread again) and moves the counter, in a transaction.
   * @returns {Promise<object | null>} the notification, null when it does not exist
   */
  async setRead(uid, id, read = true) {
    return getDb().runTransaction(async (tx) => {
      const ref = items(uid).doc(id);
      const snap = await tx.get(ref);
      if (!snap.exists) return null;
      const current = view(snap);
      if (current.read === read) return current;
      const readAt = read ? Timestamp.now() : null;
      tx.update(ref, { read, isRead: read, readAt });
      tx.set(
        inboxRef(uid),
        {
          unreadCount: FieldValue.increment(read ? -1 : 1),
          updatedAt: FieldValue.serverTimestamp(),
        },
        { merge: true },
      );
      return { ...current, read, isRead: read, readAt: readAt ? readAt.toDate() : null };
    });
  },

  /**
   * Marks every unread notification read (those `match` accepts), in batches.
   * Equality query only (read == false): no composite index.
   * @returns {Promise<number>} how many changed
   */
  async markAllRead(uid, match = () => true) {
    let changed = 0;
    let after = null;
    for (;;) {
      let query = items(uid).where('read', '==', false).limit(BATCH);
      if (after) query = query.startAfter(after);
      const snap = await query.get();
      if (snap.empty) break;
      const docs = snap.docs.filter((d) => match(view(d)));
      if (docs.length) {
        const batch = getDb().batch();
        const readAt = Timestamp.now();
        for (const d of docs) batch.update(d.ref, { read: true, isRead: true, readAt });
        batch.set(
          inboxRef(uid),
          {
            unreadCount: FieldValue.increment(-docs.length),
            updatedAt: FieldValue.serverTimestamp(),
          },
          { merge: true },
        );
        await batch.commit();
        changed += docs.length;
      }
      if (snap.size < BATCH) break;
      after = snap.docs[snap.docs.length - 1];
    }
    return changed;
  },

  /** Deletes one notification (an unread one leaves the counter too). @returns found */
  async remove(uid, id) {
    return getDb().runTransaction(async (tx) => {
      const ref = items(uid).doc(id);
      const snap = await tx.get(ref);
      if (!snap.exists) return false;
      tx.delete(ref);
      if (snap.data().read !== true) {
        tx.set(
          inboxRef(uid),
          { unreadCount: FieldValue.increment(-1), updatedAt: FieldValue.serverTimestamp() },
          { merge: true },
        );
      }
      return true;
    });
  },
};
