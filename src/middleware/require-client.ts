import type { RequestHandler } from 'express';
import { AppError, UnauthorizedError } from '../common/errors.js';

/**
 * Client portal endpoints are for client accounts only. Staff and linguists hold some of
 * the same permissions (e.g. requests:view) but use the admin and workspace endpoints.
 * Put it after `authenticate`.
 */
export const requireClient: RequestHandler = (req, _res, next) => {
  if (!req.user) throw new UnauthorizedError('Authentication is required');
  if (req.user.userType !== 'client') {
    throw new AppError(403, 'CLIENT_ONLY', 'This is only available to client accounts');
  }
  next();
};
