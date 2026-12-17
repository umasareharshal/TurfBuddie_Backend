/**
 * `pushTokens/{sha256(token)}`: one document per device, holding its FCM registration token.
 *
 *   { uid, token, platform: android | ios | web, app: player | owner | coach | null,
 *     createdAt, updatedAt }
 *
 * Keyed by the token, not by the account: when someone logs out and another account logs in
 * on the same phone, registering the token again moves it to the new account, so the old
 * account's notifications stop reaching that phone.
 *
 * This collection is the optional path (POST /api/notifications/push-tokens). The apps save
 * their token on the profile at login (`users.fcmToken(s)`, `owners.fcmToken(s)`), and
 * push-recipients.js reads both.
 *
 * Single-field queries only (no composite index).
 */
import { createHash } from 'node:crypto';

import { fromQuery, fromSnapshot } from '#src/core/db/entity.js';
import { deleteDoc, readDoc, readQuery, runTransaction, setDoc } from '#src/core/db/transaction.js';
import { COLLECTIONS, collection } from '#src/infrastructure/collections.js';

const tokens = () => collection(COLLECTIONS.PUSH_TOKENS);

export const tokenDocId = (token) => createHash('sha256').update(token).digest('hex');

const normalize = (data) => ({
  uid: data.uid ?? null,
  token: data.token ?? null,
  platform: data.platform ?? null,
  app: data.app ?? null,
  createdAt: data.createdAt ?? null,
  updatedAt: data.updatedAt ?? null,
});

const byLastSeen = (a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? ''));

export const pushTokensRepository = {
  /**
   * Registers (or refreshes) a device for an account. Keeps at most `maxDevices` devices per
   * account: the least recently seen ones beyond that are dropped.
   * @returns {Promise<{ moved: boolean, dropped: number }>}
   *   moved: the token belonged to another account until now
   */
  async register({ uid, token, platform, app = null }, { maxDevices, now = new Date() }) {
    const at = now.toISOString();
    const moved = await runTransaction(async (tx) => {
      const ref = tokens().doc(tokenDocId(token));
      const prev = fromSnapshot(await readDoc(ref, tx), normalize);
      await setDoc(
        ref,
        {
          uid,
          token,
          platform,
          app,
          createdAt: prev && prev.uid === uid ? (prev.createdAt ?? at) : at,
          updatedAt: at,
        },
        tx,
      );
      return Boolean(prev && prev.uid !== uid);
    });
    const devices = (await this.listByUser(uid)).sort(byLastSeen);
    const extra = devices.slice(maxDevices);
    await Promise.all(extra.map((d) => deleteDoc(tokens().doc(d.id))));
    return { moved, dropped: extra.length };
  },

  /** Removes a device from an account (logout). Another account's device is left alone. */
  async unregister(uid, token) {
    return runTransaction(async (tx) => {
      const ref = tokens().doc(tokenDocId(token));
      const prev = fromSnapshot(await readDoc(ref, tx), normalize);
      if (!prev || prev.uid !== uid) return false;
      await deleteDoc(ref, tx);
      return true;
    });
  },

  /** @returns {Promise<Array<{ id: string, uid: string, token: string }>>} */
  async listByUser(uid) {
    return fromQuery(await readQuery(tokens().where('uid', '==', uid)), normalize);
  },

  /** Which account each token is registered to (tokens not registered here are absent). */
  async ownersOf(list) {
    const found = await Promise.all(
      list.map(async (token) => {
        const doc = fromSnapshot(await readDoc(tokens().doc(tokenDocId(token))), normalize);
        return doc ? [token, doc.uid] : null;
      }),
    );
    return new Map(found.filter(Boolean));
  },

  /** Deletes tokens FCM reported as no longer valid (app uninstalled, token rotated). */
  async removeTokens(list) {
    await Promise.all(list.map((token) => deleteDoc(tokens().doc(tokenDocId(token)))));
  },
};
