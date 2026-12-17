import { imageSize } from 'image-size';

import { BadRequestError, NotFoundError } from '#src/core/errors/index.js';
import { deleteFile, uploadFile } from '#src/infrastructure/storage.js';
import { turfsRepository } from '#src/modules/turfs/turfs.repository.js';

import { BANNER_IMAGE, BANNER_LINK } from './banner.model.js';
import { bannersRepository } from './banners.repository.js';

const SIZE_RULE = `${BANNER_IMAGE.width} x ${BANNER_IMAGE.height} px (or a larger image with the same 2.42:1 shape, up to ${BANNER_IMAGE.maxWidth} px wide)`;

/**
 * Checks the banner image: at least 1240 x 512, same aspect ratio within 1 %, at most 3x.
 * @param {Buffer} buffer
 * @returns {{ width: number, height: number }}
 */
export function checkBannerImage(buffer) {
  let size;
  try {
    size = imageSize(buffer);
  } catch {
    throw new BadRequestError('Could not read the image. Upload a JPEG, PNG or WebP file.');
  }
  const { width, height } = size;
  const expected = BANNER_IMAGE.width / BANNER_IMAGE.height;
  const ratioOff = Math.abs(width / height - expected) / expected;
  if (
    width < BANNER_IMAGE.width ||
    height < BANNER_IMAGE.height ||
    width > BANNER_IMAGE.maxWidth ||
    ratioOff > BANNER_IMAGE.ratioTolerance
  ) {
    throw new BadRequestError(
      `Banner image must be ${SIZE_RULE}. This image is ${width} x ${height} px.`,
    );
  }
  return { width, height };
}

const toView = (banner, turfName = null) => ({
  id: banner.id,
  imageUrl: banner.imageUrl,
  linkType: banner.linkType,
  url: banner.url ?? null,
  turfId: banner.turfId ?? null,
  turfName,
  createdAt: banner.createdAt,
});

export const bannersService = {
  /**
   * @param {{ file?: { buffer: Buffer, mimetype: string, originalname: string }, url?: string,
   *           turfId?: string, adminUid: string }} input  exactly one of url / turfId
   */
  async create({ file, url, turfId, adminUid }, log) {
    if (!file) throw new BadRequestError('Banner image is required (form field "image").');
    const { width, height } = checkBannerImage(file.buffer);

    let turfName = null;
    if (turfId) {
      const turf = await turfsRepository.findById(turfId);
      if (!turf) throw new NotFoundError('Turf not found');
      if (turf.active !== true)
        throw new BadRequestError('Only active turfs can be linked to a banner.');
      turfName = turf.raw.name || null;
    }

    const extension = { 'image/png': 'png', 'image/webp': 'webp' }[file.mimetype] ?? 'jpg';
    const { url: imageUrl, path: imagePath } = await uploadFile({
      buffer: file.buffer,
      contentType: file.mimetype,
      folder: 'banners',
      filename: `banner.${extension}`,
    });

    try {
      const id = await bannersRepository.create({
        imageUrl,
        imagePath,
        imageWidth: width,
        imageHeight: height,
        linkType: turfId ? BANNER_LINK.TURF : BANNER_LINK.URL,
        url: turfId ? null : url,
        turfId: turfId ?? null,
        active: true,
        createdBy: adminUid,
      });
      return toView(await bannersRepository.findById(id), turfName);
    } catch (err) {
      await deleteFile(imagePath, log); // do not leave an orphaned image behind
      throw err;
    }
  },

  /** Active banners for the apps. Banners whose turf is no longer active are left out. */
  async listActive() {
    const [banners, activeTurfs] = await Promise.all([
      bannersRepository.listActive(),
      turfsRepository.list({ activeOnly: true }),
    ]);
    const turfNames = new Map(activeTurfs.map((t) => [t.id, t.raw.name || null]));
    return banners
      .filter((b) => b.linkType !== BANNER_LINK.TURF || turfNames.has(b.turfId))
      .map((b) => toView(b, b.turfId ? turfNames.get(b.turfId) : null));
  },
};
