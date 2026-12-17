/**
 * Coach files in Firebase Storage:
 *   photo        public image (long-lived signed URL, like turf and banner images)
 *   ID document  private: `private/coach-id-docs/<coachId>/...`, no public link; admins read it
 *                through a link that expires after ID_DOC_LINK_MINUTES
 */
import { imageSize } from 'image-size';

import { BadRequestError } from '#src/core/errors/index.js';
import {
  deleteFile,
  signedReadUrl,
  uploadFile,
  uploadPrivateFile,
} from '#src/infrastructure/storage.js';

import { ID_DOC_LINK_MINUTES } from './coaching.model.js';

export const MIN_PHOTO_SIZE = 200;

const EXTENSIONS = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'application/pdf': 'pdf',
};

/** Profile photos must be at least 200 x 200 px. */
export function checkPhoto(buffer) {
  let size;
  try {
    size = imageSize(buffer);
  } catch {
    throw new BadRequestError('Could not read the photo. Upload a JPEG, PNG or WebP image.');
  }
  if (size.width < MIN_PHOTO_SIZE || size.height < MIN_PHOTO_SIZE) {
    throw new BadRequestError(
      `Photo must be at least ${MIN_PHOTO_SIZE} x ${MIN_PHOTO_SIZE} px. This one is ${size.width} x ${size.height} px.`,
    );
  }
}

/** @returns {Promise<{ photoUrl: string, photoPath: string }>} */
export async function storePhoto(file) {
  checkPhoto(file.buffer);
  const { url, path } = await uploadFile({
    buffer: file.buffer,
    contentType: file.mimetype,
    folder: 'coaches/photos',
    filename: `photo.${EXTENSIONS[file.mimetype] ?? 'jpg'}`,
  });
  return { photoUrl: url, photoPath: path };
}

/** @returns {Promise<string>} the private storage path */
export async function storeIdDocument(coachId, file) {
  const path = `private/coach-id-docs/${coachId}/${Date.now()}.${EXTENSIONS[file.mimetype] ?? 'bin'}`;
  await uploadPrivateFile({ buffer: file.buffer, contentType: file.mimetype, path });
  return path;
}

/** @returns {Promise<{ url: string, expiresAt: Date }>} */
export function idDocumentLink(path) {
  return signedReadUrl(path, ID_DOC_LINK_MINUTES);
}

export { deleteFile };
