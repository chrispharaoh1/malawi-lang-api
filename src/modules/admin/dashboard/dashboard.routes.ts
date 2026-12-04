import { Router } from 'express';
import { requirePermission } from '../../../middleware/require-permission.js';
import { validate } from '../../../middleware/validate.js';
import { dashboardController as c } from './dashboard.controller.js';
import { dashboardQuery } from './dashboard.schema.js';

/**
 * API_Endpoints.md "Admin > Dashboard" (Phase 1). Mounted under /admin, after authenticate
 * and requireStaff.
 */
export const adminDashboardRouter = Router();

adminDashboardRouter.get(
  '/dashboard',
  requirePermission('requests:view'),
  validate({ query: dashboardQuery }),
  c.summary,
);
adminDashboardRouter.get(
  '/dashboard/alerts',
  requirePermission('requests:view'),
  validate({ query: dashboardQuery }),
  c.alerts,
);
adminDashboardRouter.get(
  '/dashboard/workload',
  requirePermission('tasks:view'),
  validate({ query: dashboardQuery }),
  c.workload,
);
