/**
 * Multipart form uploads (multer, kept in memory, never written to disk).
 * Only images, at most 4 MB, one file per field.
 */
import multer from 'multer';

import { BadRequestError } from '#src/core/errors/index.js';

export const IMAGE_TYPES = Object.freeze(['image/jpeg', 'image/png', 'image/webp']);
// 4 MB: Vercel rejects any request body over 4.5 MB (FUNCTION_PAYLOAD_TOO_LARGE) before it reaches
// the app, so a larger limit here would only give a less helpful error. A form with several files
// must also stay under 4.5 MB in total.
export const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_MB = MAX_IMAGE_BYTES / (1024 * 1024);

/**
 * Parses a multipart form into `req.body` (text fields; repeated fields become arrays) and
 * `req.file` (the optional image).
 * @param {string} field form field that holds the image, e.g. "image"
 */
export function imageUpload(field) {
  const parse = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_IMAGE_BYTES, files: 1, fields: 50 },
    fileFilter: (_req, file, done) => {
      if (IMAGE_TYPES.includes(file.mimetype)) done(null, true);
      else done(new BadRequestError('Image must be a JPEG, PNG or WebP file.'));
    },
  }).single(field);

  return (req, res, next) => {
    parse(req, res, (err) => {
      if (!err) return next();
      if (err instanceof multer.MulterError) {
        const message =
          err.code === 'LIMIT_FILE_SIZE'
            ? `Image must be at most ${MAX_MB} MB.`
            : `Invalid upload: ${err.message}`;
        return next(new BadRequestError(message));
      }
      return next(err);
    });
  };
}

export const PDF_TYPE = 'application/pdf';

/**
 * The real type of a file from its first bytes (the browser-sent mimetype can be wrong or
 * forged). Returns null for anything that is not a JPEG, PNG, WebP or PDF.
 * @param {Buffer} buffer
 */
export function detectFileType(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  if (buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])))
    return 'image/png';
  if (buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP')
    return 'image/webp';
  if (buffer.toString('ascii', 0, 5) === '%PDF-') return PDF_TYPE;
  return null;
}

/**
 * Multipart form with several named files, each at most 4 MB, one file per field:
 *   fileUploads({ photo: { types: IMAGE_TYPES, label: 'Photo' },
 *                 idDocument: { types: [...IMAGE_TYPES, PDF_TYPE], label: 'ID document' } })
 * Sets `req.files.<field>` to the file (or leaves it undefined) and `req.body` to the text
 * fields. Each file's type is checked from its content, and `file.mimetype` is set to it.
 * @param {Record<string, { types: string[], label: string }>} spec
 */
export function fileUploads(spec) {
  const names = Object.keys(spec);
  const describe = (types) =>
    types
      .map((t) => ({ [PDF_TYPE]: 'PDF' })[t] ?? t.replace('image/', '').toUpperCase())
      .join(', ');

  const parse = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_IMAGE_BYTES, files: names.length, fields: 50 },
    fileFilter: (_req, file, done) => {
      const rule = spec[file.fieldname];
      if (!rule) return done(new BadRequestError(`Unexpected file field "${file.fieldname}".`));
      if (rule.types.includes(file.mimetype)) return done(null, true);
      return done(new BadRequestError(`${rule.label} must be one of: ${describe(rule.types)}.`));
    },
  }).fields(names.map((name) => ({ name, maxCount: 1 })));

  return (req, res, next) => {
    parse(req, res, (err) => {
      if (err instanceof multer.MulterError) {
        const message =
          err.code === 'LIMIT_FILE_SIZE'
            ? `Each file must be at most ${MAX_MB} MB.`
            : `Invalid upload: ${err.message}`;
        return next(new BadRequestError(message));
      }
      if (err) return next(err);

      const files = {};
      for (const name of names) {
        const file = req.files?.[name]?.[0];
        if (!file) continue;
        const actual = detectFileType(file.buffer);
        if (!actual || !spec[name].types.includes(actual)) {
          return next(
            new BadRequestError(
              `${spec[name].label} must be one of: ${describe(spec[name].types)}.`,
            ),
          );
        }
        files[name] = { ...file, mimetype: actual };
      }
      req.files = files;
      return next();
    });
  };
}
