import { Router } from 'express';
import { requirePermission } from '../../../middleware/require-permission.js';
import { optionalIdempotency } from '../../../middleware/idempotency.js';
import { validate } from '../../../middleware/validate.js';
import { requestIdParams } from '../requests/requests.schema.js';
import { adminDeliverablesController as c } from './deliverables.controller.js';
import {
  createDeliverableBody,
  deliverableIdParams,
  publishAllBody,
  publishBody,
} from './deliverables.schema.js';

/**
 * API_Endpoints.md "Admin > Deliverables" (Phase 1). Mounted under /admin, after
 * authenticate and requireStaff. There is no unpublish: a new version replaces a delivered one;
 * a draft can be deleted.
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
  optionalIdempotency('POST /admin/deliverables/{deliverableId}/publish'),
  c.publish,
);
adminDeliverablesRouter.post(
  '/requests/:requestId/deliverables/publish-all',
  requirePermission('requests:change_status'),
  validate({ params: requestIdParams, body: publishAllBody }),
  optionalIdempotency('POST /admin/requests/{requestId}/deliverables/publish-all'),
  c.publishAll,
);
adminDeliverablesRouter.delete(
  '/deliverables/:deliverableId',
  requirePermission('requests:edit'),
  validate({ params: deliverableIdParams }),
  c.removeDraft,
);
adminDeliverablesRouter.get(
  '/deliverables/:deliverableId/content',
  requirePermission('requests:view'),
  validate({ params: deliverableIdParams }),
  c.content,
);
