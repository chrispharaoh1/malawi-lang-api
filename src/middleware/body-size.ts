import type { RequestHandler } from 'express';
import { AppError } from '../common/errors.js';

/**
 * Caps a JSON body below the app-wide 1 MB limit (for example 256 KB for page sections).
 * Measured on the parsed body, so it also works without a Content-Length header.
 */
export function maxJsonBytes(limit: number): RequestHandler {
  return (req, _res, next) => {
    const size = Buffer.byteLength(JSON.stringify(req.body ?? {}), 'utf8');
    if (size > limit) {
      next(
        new AppError(413, 'PAYLOAD_TOO_LARGE', 'The request body is too large', {
          max_bytes: limit,
          bytes: size,
        }),
      );
      return;
    }
    next();
  };
}
