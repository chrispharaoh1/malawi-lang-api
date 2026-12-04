import type { Request, RequestHandler } from 'express';
import { AppError } from '../common/errors.js';

/** 8 to 64 visible ASCII characters (a UUID is a good choice). */
const VALID_KEY = /^[\x21-\x7e]{8,64}$/;

/**
 * Money endpoints require an Idempotency-Key header, so a retried request (lost response,
 * double click) never starts a second payment. 400 IDEMPOTENCY_KEY_REQUIRED otherwise.
 */
export const requireIdempotencyKey: RequestHandler = (req, _res, next) => {
  const key = req.get('Idempotency-Key');
  if (!key || !VALID_KEY.test(key)) {
    throw new AppError(
      400,
      'IDEMPOTENCY_KEY_REQUIRED',
      'Send an Idempotency-Key header of 8 to 64 characters (for example a UUID)',
    );
  }
  next();
};

/** The header checked by requireIdempotencyKey. */
export function idempotencyKey(req: Request): string {
  return req.get('Idempotency-Key') ?? '';
}
