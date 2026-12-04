import type { RequestHandler } from 'express';
import { UnauthorizedError } from '../common/errors.js';

/**
 * The admin area is for staff accounts only. Clients and linguists hold some of the same
 * permission codes (e.g. requests:view, files:download) for their own portals; inside /admin
 * those must not count. Mounted on the admin router after `authenticate`.
 *
 * A non-staff user keeps their identity but loses every permission for the rest of the
 * request, so each admin route's requirePermission() answers 403 PERMISSION_DENIED (naming
 * the permission), the same answer as for a staff member without it. Every admin route must
 * therefore use requirePermission().
 */
export const requireStaff: RequestHandler = (req, _res, next) => {
  if (!req.user) throw new UnauthorizedError('Authentication is required');
  if (req.user.userType !== 'staff') {
    req.user = { ...req.user, permissions: {} };
    req.permissionScope = undefined;
  }
  next();
};
