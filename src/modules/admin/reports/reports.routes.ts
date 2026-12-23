import { Router } from 'express';
import { requirePermission } from '../../../middleware/require-permission.js';
import { validate } from '../../../middleware/validate.js';
import { reportsController as c } from './reports.controller.js';
import { catalogueQuery, reportParams, reportQuery } from './reports.schema.js';

/**
 * API_Endpoints.md "Admin > Reports" (Prompt B11, Phase 1). Mounted under /admin, after
 * authenticate and requireStaff. reports:view is held by admin and super_admin only, and only
 * scope "all" opens a report (the service answers 403 otherwise).
 * TODO(phase-2): POST /admin/reports/exports and GET /admin/reports/exports/{exportId}
 * (background CSV or PDF exports, reports:export).
 */
export const adminReportsRouter = Router();

adminReportsRouter.get(
  '/reports',
  requirePermission('reports:view'),
  validate({ query: catalogueQuery }),
  c.catalogue,
);
adminReportsRouter.get(
  '/reports/:key',
  requirePermission('reports:view'),
  validate({ params: reportParams, query: reportQuery }),
  c.report,
);
