/**
 * Finds the devices to push to for one person.
 *
 *   recipient = { uid?, phone?, kind?: 'user' | 'owner', role? }
 *
 * kind picks where the app saved its token (owners/ for the owner app); role (user, owner,
 * coach, admin) only labels the stored in-app notification (inbox.service.js).
 *
 * - No uid (a split teammate typed in by phone): the account with that phone, if any.
 * - The tokens the apps save on the profile at login: `users/{uid}.fcmToken(s)`, or
 *   `owners/{uid}.fcmToken(s)` for kind 'owner'. Such a token is ignored once it is registered
 *   to another account through the endpoint below (the phone changed hands).
 * - Devices registered through POST /api/notifications/push-tokens (pushTokens).
 */
import { ownersRepository } from '#src/modules/owners/owners.repository.js';
import { usersRepository } from '#src/modules/users/users.repository.js';

import { pushTokensRepository } from './push-tokens.repository.js';

const strings = (list) =>
  list.filter((t) => typeof t === 'string' && t.trim()).map((t) => t.trim());

/** Tokens saved on the profile document, and that document (for pruning). */
async function profileTokens(uid, kind, user) {
  if (kind === 'owner') {
    const owner = await ownersRepository.findById(uid);
    const raw = owner?.raw ?? {};
    const list = strings([raw.fcmToken, ...(Array.isArray(raw.fcmTokens) ? raw.fcmTokens : [])]);
    return { list, raw, repository: ownersRepository };
  }
  const profile = user ?? (await usersRepository.findById(uid));
  return {
    list: strings(profile?.fcmTokens ?? []),
    raw: profile?.raw ?? {},
    repository: usersRepository,
  };
}

/**
 * @returns {Promise<{ uid: string | null, tokens: string[],
 *   prune: (dead: string[]) => Promise<void> }>}
 */
export async function resolvePushRecipient(
  { uid = null, phone = null, kind = 'user' } = {},
  { withTokens = true } = {},
) {
  let user = null;
  if (!uid && phone) {
    user = await usersRepository.findByPhone(phone);
    uid = user?.id ?? null;
  }
  if (!uid) return { uid: null, tokens: [], prune: async () => {} };
  // Push switched off: only the account is needed (for the in-app notification list).
  if (!withTokens) return { uid, tokens: [], prune: async () => {} };

  const [registered, profile] = await Promise.all([
    pushTokensRepository.listByUser(uid),
    profileTokens(uid, kind, user),
  ]);
  const own = new Set(strings(registered.map((d) => d.token)));
  const others = profile.list.filter((t) => !own.has(t));
  const owners = others.length ? await pushTokensRepository.ownersOf(others) : new Map();
  const profileKept = others.filter((t) => !owners.has(t) || owners.get(t) === uid);
  const tokens = [...new Set([...own, ...profileKept])];

  return {
    uid,
    tokens,
    async prune(dead) {
      if (!dead.length) return;
      await Promise.all([
        pushTokensRepository.removeTokens(dead.filter((t) => own.has(t))),
        profile.repository.removeFcmTokens(
          uid,
          dead.filter((t) => profileKept.includes(t)),
          profile.raw,
        ),
      ]);
    },
  };
}
