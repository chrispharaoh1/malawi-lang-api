import { Router } from 'express';
import { requirePermission } from '../../../middleware/require-permission.js';
import { validate } from '../../../middleware/validate.js';
import { requestIdParams } from '../requests/requests.schema.js';
import { adminDeliverablesController as c } from './deliverables.controller.js';
import { createDeliverableBody, deliverableIdParams, publishBody } from './deliverables.schema.js';

/**
 * API_Endpoints.md "Admin > Deliverables" (Phase 1). Mounted under /admin, after
 * authenticate and requireStaff. There is no unpublish: a new version replaces a delivered one.
 */
export const adminDeliverablesRouter = Router();

adminDeliverablesRouter.post(
  '/requests/:requestId/deliverables',
  requirePermission('requests:edit'),
  validate({ params: requestIdParams, body: createDeliverableBody }),
  c.create,
);
adminDeliverablesRouter.get(
  '/requests/:requestId/deliverables',
  requirePermission('requests:view'),
  validate({ params: requestIdParams }),
  c.list,
);
adminDeliverablesRouter.post(
  '/deliverables/:deliverableId/publish',
  requirePermission('requests:change_status'),
  validate({ params: deliverableIdParams, body: publishBody }),
  c.publish,
);
