/**
 * The turf owner's own profile (`owners/{uid}`), for the Partner App. The owner reads and edits
 * their contact details and photo; the login email, role and turf assignments are admin-only.
 */
import { FieldValue } from 'firebase-admin/firestore';

import { toIsoString } from '#src/core/db/dates.js';
import { BadRequestError, NotFoundError } from '#src/core/errors/index.js';
import { logger } from '#src/core/logger.js';
import { deleteFile, uploadFile } from '#src/infrastructure/storage.js';
import { authAccounts } from '#src/modules/auth/auth-accounts.js';
import { checkPhoto } from '#src/modules/coaching/coach-files.js';
import { turfsRepository } from '#src/modules/turfs/turfs.repository.js';

import { ownersRepository } from './owners.repository.js';

/** What the owner sees of their profile. */
export function ownerProfileView(owner, turfs = []) {
  return {
    uid: owner.id,
    name: owner.name ?? null,
    email: owner.email ?? null,
    emailVerified: owner.emailVerified === true,
    mobile: owner.mobile ?? (owner.phone ? owner.phone.slice(-10) : null),
    phone: owner.phone ?? null,
    area: owner.area ?? null,
    city: owner.city ?? null,
    state: owner.state ?? null,
    pincode: owner.pincode ?? null,
    gender: owner.gender ?? null,
    dob: owner.dob ?? null,
    photoUrl: owner.photoUrl || null,
    createdBy: owner.createdBy ?? 'self',
    createdAt: toIsoString(owner.createdAt),
    updatedAt: toIsoString(owner.updatedAt),
    turfs: {
      total: turfs.length,
      active: turfs.filter((t) => t.active !== false).length,
      items: turfs.map((t) => ({ id: t.id, name: t.name ?? null, active: t.active !== false })),
    },
  };
}

const PHOTO_EXTENSIONS = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };

/** Same checks and storage as coach photos (min size, public cached URL), own folder. */
async function storeOwnerPhoto(uid, file) {
  checkPhoto(file.buffer);
  const { url, path } = await uploadFile({
    buffer: file.buffer,
    contentType: file.mimetype,
    folder: `owners/photos/${uid}`,
    filename: `photo.${PHOTO_EXTENSIONS[file.mimetype] ?? 'jpg'}`,
  });
  return { photoUrl: url, photoPath: path };
}

async function ownOwner(identity) {
  const owner = await ownersRepository.findById(identity.uid);
  if (!owner) throw new NotFoundError('No owner profile for this account');
  return owner;
}

async function view(uid) {
  const [owner, turfs] = await Promise.all([
    ownersRepository.findById(uid),
    turfsRepository.listByOwner(uid),
  ]);
  if (!owner) throw new NotFoundError('No owner profile for this account');
  return ownerProfileView(owner, turfs);
}

export const ownerProfileService = {
  /** GET /me/profile */
  async get(identity) {
    return { profile: await view(identity.uid) };
  },

  /**
   * PATCH /me/profile. Only the fields sent change; null clears an optional one. A new name is
   * also set as the Firebase account's display name (best effort).
   */
  async update(identity, patch, log = logger) {
    await ownOwner(identity);
    const changes = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined));
    if (changes.mobile) changes.phone = `+91${changes.mobile}`;
    await ownersRepository.update(identity.uid, {
      ...changes,
      updatedAt: FieldValue.serverTimestamp(),
    });
    if (changes.name) {
      await authAccounts
        .update(identity.uid, { displayName: changes.name })
        .catch((err) => log.warn({ err }, 'Could not update the owner display name'));
    }
    return { profile: await view(identity.uid), updated: Object.keys(patch) };
  },

  /**
   * PUT /me/profile/photo (multipart `photo`): stored like coach photos (public, cached URL);
   * the old photo is deleted after the profile points to the new one.
   */
  async replacePhoto(identity, file, log = logger) {
    if (!file) throw new BadRequestError('Photo is required (file field "photo").');
    const owner = await ownOwner(identity);
    const photo = await storeOwnerPhoto(identity.uid, file);
    try {
      await ownersRepository.update(identity.uid, {
        ...photo,
        updatedAt: FieldValue.serverTimestamp(),
      });
    } catch (err) {
      await deleteFile(photo.photoPath, log);
      throw err;
    }
    if (owner.photoPath) await deleteFile(owner.photoPath, log);
    return { profile: await view(identity.uid) };
  },
};
