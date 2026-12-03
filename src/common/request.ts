import type { Request } from 'express';
import type { AuthUser } from './types.js';
import { UnauthorizedError } from './errors.js';

/** req.user on a route behind authenticate. Throws 401 if the middleware was not applied. */
export function requireUser(req: Request): AuthUser {
  if (!req.user) throw new UnauthorizedError('Authentication is required');
  return req.user;
}
