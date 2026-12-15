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
/**
 * Like requirePermission, for routes where any of several permissions lets the caller in (the
 * service then checks what each one allows). req.permissionScope is the scope of the first
 * permission held, in the order given. 403 names the first permission.
 */
export function requireAnyPermission(...permissions: PermissionCode[]): RequestHandler {
  return (req, _res, next) => {
    if (!req.user) throw new UnauthorizedError('Authentication is required');
    for (const permission of permissions) {
      const scope = effectiveScope(req.user, permission);
      if (scope) {
        req.permissionScope = scope;
        next();
        return;
      }
    }
    throw new AppError(
      403,
      'PERMISSION_DENIED',
      `You need the "${permissions[0]}" permission to do this`,
      { permission: permissions[0], any_of: permissions },
    );
  };
}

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
