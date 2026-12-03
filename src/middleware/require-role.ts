import type { RequestHandler } from 'express';
import { ForbiddenError, UnauthorizedError } from '../common/errors.js';
import type { SystemRole, UserType } from '../config/constants.js';

/**
 * Allows the request if the user's user_type (client, staff, linguist) or one of their role
 * slugs (super_admin, admin, ...) is in the list. Put it after `authenticate`.
 * Example: requireRole('linguist') for the /work area, requireRole('client') for the portal.
 */
export function requireRole(...allowed: readonly (UserType | SystemRole)[]): RequestHandler {
  return (req, _res, next) => {
    if (!req.user) throw new UnauthorizedError('Authentication is required');
    const { userType, roles } = req.user;
    if (
      !allowed.includes(userType) &&
      !roles.some((role) => (allowed as readonly string[]).includes(role))
    ) {
      throw new ForbiddenError('Your account type cannot use this endpoint', {
        allowed: [...allowed],
      });
    }
    next();
  };
}
