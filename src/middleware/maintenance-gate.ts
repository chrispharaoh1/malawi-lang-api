import type { Request, RequestHandler } from 'express';
import { logger } from '../lib/logger.js';
import { authService } from '../modules/auth/auth.service.js';
import {
  maintenanceModeService,
  mayWorkDuringMaintenance,
} from '../services/maintenance-mode.service.js';

/** Open while maintenance is on: METHOD path (lower case, no trailing slash). */
const OPEN = new Set([
  'GET /health',
  'GET /health/ready',
  'GET /version',
  'GET /api/v1/health',
  'GET /api/v1/health/ready',
  'GET /api/v1/version',
  'GET /api/v1/public/maintenance',
  'GET /api/v1/public/config',
  'POST /api/v1/auth/refresh',
  'POST /api/v1/auth/logout',
  // Sign-in: the auth service refuses everyone but allowed staff, after the password.
  'POST /api/v1/auth/login',
  'POST /api/v1/auth/google',
]);
/** Payment provider callbacks must always be received, verified and processed. */
const OPEN_PREFIXES = ['/api/v1/webhooks/'];

function isOpen(req: Request): boolean {
  const path = req.path.toLowerCase().replace(/\/+$/, '') || '/';
  const method = req.method === 'HEAD' ? 'GET' : req.method;
  return OPEN.has(`${method} ${path}`) || OPEN_PREFIXES.some((p) => path.startsWith(p));
}

/**
 * Maintenance mode gate (rules: src/services/maintenance-mode.service.ts). Runs before every
 * route. Off: one cached read, then next(). On: open paths pass; a request with a bearer
 * token is authenticated here (an invalid or expired token is 401 as usual, so the app can
 * refresh) and passes when the user may still work; everything else is
 * 503 MAINTENANCE_MODE with Retry-After.
 */
export const maintenanceGate: RequestHandler = async (req, _res, next) => {
  if (isOpen(req)) {
    next();
    return;
  }
  let state;
  try {
    state = await maintenanceModeService.state();
  } catch (err) {
    logger.warn({ err, event: 'maintenance.state_unreadable' }, 'Maintenance state unreadable');
    next();
    return;
  }
  if (!state.enabled) {
    next();
    return;
  }
  const [scheme, token] = (req.get('Authorization') ?? '').split(' ');
  if (scheme?.toLowerCase() === 'bearer' && token) {
    const user = await authService.authenticateAccessToken(token.trim());
    if (mayWorkDuringMaintenance(state, user)) {
      next();
      return;
    }
  }
  throw maintenanceModeService.error(state, req.language);
};
