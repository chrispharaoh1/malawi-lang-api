import type { Request } from 'express';
import { clientInfo } from '../modules/auth/auth.service.js';
import type { AuditContext } from '../services/audit.service.js';

/**
 * Reads the actor, IP address and user agent from the request for the audit log.
 * Controllers pass the result to services, which never read req themselves.
 */
export function auditContext(req: Request): AuditContext {
  const client = clientInfo(req.ip, req.get('User-Agent'));
  return { actorId: req.user?.id ?? null, ipAddress: client.ip, userAgent: client.userAgent };
}
