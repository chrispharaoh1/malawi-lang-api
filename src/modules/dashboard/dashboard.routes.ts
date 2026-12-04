import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate.js';
import { noStore } from '../../middleware/cache-control.js';
import { requireClient } from '../../middleware/require-client.js';
import { requirePermission } from '../../middleware/require-permission.js';
import { dashboardController } from './dashboard.controller.js';

/** API_Endpoints.md, Client Portal > Dashboard (Phase 1). The staff dashboard comes later. */
export const dashboardRouter = Router();

dashboardRouter.get(
  '/client',
  authenticate,
  requireClient,
  noStore,
  requirePermission('requests:view'),
  dashboardController.client,
);
