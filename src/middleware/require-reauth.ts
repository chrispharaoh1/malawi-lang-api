import type { Request, RequestHandler } from 'express';
import { AppError, UnauthorizedError } from '../common/errors.js';
import { authService } from '../modules/auth/auth.service.js';

const reauthRequired = (message: string) =>
  new AppError(403, 'REAUTH_REQUIRED', message, { field: 'current_password' });

/**
 * Re-authentication for sensitive actions: the body must carry the signed-in user's
 * current_password. Missing or wrong gives 403 REAUTH_REQUIRED.
 *
 * Put it after `authenticate` and after `validate` (the body schema must allow an optional
 * current_password). The password is removed from req.body once checked, so it cannot reach
 * services, audit data or logs. It is never logged or returned.
 *
 * `when` makes it conditional, e.g. only when sensitive permissions are being granted.
 */
export function requireReauth(
  options: { when?: (req: Request) => boolean | Promise<boolean> } = {},
): RequestHandler {
  return async (req, _res, next) => {
    if (!req.user) throw new UnauthorizedError('Authentication is required');

    const body = (req.body ?? {}) as Record<string, unknown>;
    const password = body.current_password;
    delete body.current_password;

    if (options.when && !(await options.when(req))) {
      next();
      return;
    }
    if (typeof password !== 'string' || password.length === 0) {
      throw reauthRequired('Confirm your current password to do this');
    }
    if (!(await authService.verifyCurrentPassword(req.user.id, password))) {
      throw reauthRequired('Your current password is incorrect');
    }
    next();
  };
}
