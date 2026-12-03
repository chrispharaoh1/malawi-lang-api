import type { RequestHandler } from 'express';
import { AppError, UnauthorizedError } from '../common/errors.js';
import type { PermissionCode } from '../config/permissions.js';
import { effectiveScope } from '../services/permission.service.js';

/**
 * Requires a "module:action" permission. Put it after `authenticate`.
 * 401 if not signed in, 403 PERMISSION_DENIED (naming the permission) if not held.
 * Sets req.permissionScope to the scope that applies (all, team, own or org), with the
 * client-without-organisation rule already applied.
 */
export function requirePermission(permission: PermissionCode): RequestHandler {
  return (req, _res, next) => {
    if (!req.user) throw new UnauthorizedError('Authentication is required');
    const scope = effectiveScope(req.user, permission);
    if (!scope) {
      throw new AppError(
        403,
        'PERMISSION_DENIED',
        `You need the "${permission}" permission to do this`,
        { permission },
      );
    }
    req.permissionScope = scope;
    next();
  };
}
