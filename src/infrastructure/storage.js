/**
 * Firebase Storage (Google Cloud Storage). Public images (turfs, banners, coach photos) work
 * like the Next.js helper (lib/firebase/storage-admin.ts): files under
 * `<folder>/<timestamp>_<name>`, readable through a long-lived signed URL, cached for a year.
 * Private files (coach ID documents) have no public link; see `uploadPrivateFile`.
 */
import { config } from '#src/config/index.js';
import { getAdminStorage } from '#src/infrastructure/firebase.js';

const bucket = () => {
  const storage = getAdminStorage();
  return config.firebase.storageBucket
    ? storage.bucket(config.firebase.storageBucket)
    : storage.bucket();
};

const safeSegment = (value) => value.replace(/[^a-zA-Z0-9._-]/g, '_');

/**
 * @param {{ buffer: Buffer, contentType: string, folder: string, filename: string }} file
 * @returns {Promise<{ url: string, path: string }>}
 */
export async function uploadFile({ buffer, contentType, folder, filename }) {
  const safeFolder = folder.replace(/[^a-zA-Z0-9._/-]/g, '_').replace(/\/+/g, '/');
  const path = `${safeFolder}/${Date.now()}_${safeSegment(filename)}`;
  const file = bucket().file(path);
  await file.save(buffer, {
    contentType,
    metadata: { cacheControl: 'public, max-age=31536000, immutable' },
    resumable: false,
  });
  const [url] = await file.getSignedUrl({ action: 'read', expires: '12-31-2099' });
  return { url, path };
}

/** Storage path from a signed URL, a Firebase download URL or a plain path. */
export function storagePathFrom(urlOrPath) {
  if (!urlOrPath) return null;
  let path = urlOrPath;
  try {
    const url = new URL(urlOrPath);
    const firebaseStyle = url.pathname.match(/\/o\/(.+)$/);
    if (firebaseStyle) path = decodeURIComponent(firebaseStyle[1]);
    else path = decodeURIComponent(url.pathname.replace(/^\/+/, '')); // signed URL: /<bucket>/<path>
  } catch {
    // not a URL: already a path
  }
  const bucketName = config.firebase.storageBucket;
  if (bucketName && path.startsWith(`${bucketName}/`)) path = path.slice(bucketName.length + 1);
  return path;
}

/** Best-effort delete; never throws (an orphaned image must not fail the request). */
export async function deleteFile(urlOrPath, log) {
  try {
    const path = storagePathFrom(urlOrPath);
    if (path) await bucket().file(path).delete({ ignoreNotFound: true });
  } catch (err) {
    log?.warn({ err }, 'Failed to delete file from storage');
  }
}

/** Whether a stored file exists (used by tests). */
export async function fileExists(urlOrPath) {
  const path = storagePathFrom(urlOrPath);
  if (!path) return false;
  const [exists] = await bucket().file(path).exists();
  return exists;
}

/**
 * Private file (e.g. a coach's ID document): stored without any public or long-lived link.
 * Read it only through `signedReadUrl`. Keep such files under `private/`, and make sure the
 * Storage security rules deny client access to `private/**`.
 * @param {{ buffer: Buffer, contentType: string, path: string }} file full object path
 * @returns {Promise<{ path: string }>}
 */
export async function uploadPrivateFile({ buffer, contentType, path }) {
  await bucket()
    .file(path)
    .save(buffer, {
      contentType,
      metadata: { cacheControl: 'private, no-store' },
      resumable: false,
    });
  return { path };
}

/**
 * Short-lived read link for a private file.
 * @returns {Promise<{ url: string, expiresAt: Date }>}
 */
export async function signedReadUrl(path, minutes) {
  const expiresAt = new Date(Date.now() + minutes * 60 * 1000);
  const [url] = await bucket().file(path).getSignedUrl({ action: 'read', expires: expiresAt });
  return { url, expiresAt };
}
