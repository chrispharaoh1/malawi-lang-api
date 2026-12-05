import { Router } from 'express';
import { noStore } from '../../../middleware/cache-control.js';
import { requirePermission } from '../../../middleware/require-permission.js';
import { validate } from '../../../middleware/validate.js';
import { adminAuditController as c } from './audit.controller.js';
import { listAuditLogsQuery, logIdParams } from './audit.schema.js';

/**
 * API_Endpoints.md "Admin > Audit, settings, compliance and utilities": the audit log.
 * Read only, forever: no PATCH, PUT or DELETE route exists for it (those methods get 404).
 * TODO(phase-2): GET /admin/audit-logs/export.
 */
export const adminAuditRouter = Router();

const VIEW = requirePermission('audit:view');

adminAuditRouter.use('/audit-logs', noStore);
adminAuditRouter.get('/audit-logs', VIEW, validate({ query: listAuditLogsQuery }), c.list);
adminAuditRouter.get('/audit-logs/:logId', VIEW, validate({ params: logIdParams }), c.get);
