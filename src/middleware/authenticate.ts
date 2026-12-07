import type { RequestHandler } from 'express';
import { UnauthorizedError } from '../common/errors.js';
import { authService } from '../modules/auth/auth.service.js';

/**
 * Requires "Authorization: Bearer <access token>". Verifies the token and its session,
 * loads the user (rejecting suspended and deleted accounts) and sets req.user with roles,
 * permissions with scopes, and organisation.
 *
 * TODO(phase-4): partner API keys (X-API-Key) get their own middleware.
 */
export const authenticate: RequestHandler = async (req, _res, next) => {
  const header = req.get('Authorization') ?? '';
  const [scheme, token] = header.split(' ');
  if (scheme?.toLowerCase() !== 'bearer' || !token) {
    throw new UnauthorizedError('Authentication is required');
  }
  req.user = await authService.authenticateAccessToken(token.trim());
  next();
};

/**
 * For endpoints that also work signed out: with an Authorization header it behaves exactly
 * like authenticate (an invalid or expired token is still 401); without one, req.user stays
 * unset.
 */
export const authenticateIfPresent: RequestHandler = async (req, res, next) => {
  if (!req.get('Authorization')) {
    next();
    return;
  }
  await authenticate(req, res, next);
};
