import type { RequestHandler } from 'express';
import multer from 'multer';
import { AppError, ValidationError } from '../common/errors.js';

/**
 * Small files through the API (public form attachments, avatars): multipart/form-data with
 * one file in the field "file", kept in memory. Large files never come through here; they
 * use the signed multipart upload flow (POST /uploads).
 * The file ends up in req.file; other form fields in req.body.
 */
export function singleFileUpload(options: { maxBytes: number; field?: string }): RequestHandler {
  const field = options.field ?? 'file';
  const parse = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: options.maxBytes, files: 1, fields: 20, fieldSize: 64 * 1024 },
  }).single(field);

  return (req, res, next) => {
    parse(req, res, (err: unknown) => {
      if (err instanceof multer.MulterError) {
        if (err.code === 'LIMIT_FILE_SIZE') {
          next(
            new AppError(413, 'FILE_TOO_LARGE', 'The file is too large', {
              max_bytes: options.maxBytes,
            }),
          );
          return;
        }
        next(
          new ValidationError('The upload is not valid', {
            issues: [{ path: err.field ?? field, code: err.code, message: err.message }],
          }),
        );
        return;
      }
      if (err) {
        next(err);
        return;
      }
      if (!req.file) {
        next(
          new ValidationError('Choose a file to upload', {
            issues: [
              { path: field, code: 'required', message: `Send the file in the "${field}" field` },
            ],
          }),
        );
        return;
      }
      next();
    });
  };
}
