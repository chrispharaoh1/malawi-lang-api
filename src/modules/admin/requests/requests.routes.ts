import { Router } from 'express';
import { requirePermission } from '../../../middleware/require-permission.js';
import { validate } from '../../../middleware/validate.js';
import { adminRequestsController as c } from './requests.controller.js';
import {
  assignBody,
  bulkBody,
  changeStatusBody,
  listAdminRequestsQuery,
  patchAdminRequestBody,
  reasonBody,
  requestIdParams,
} from './requests.schema.js';

/**
 * API_Endpoints.md "Admin > Requests" (Phase 1). Mounted under /admin, after authenticate
 * and requireStaff.
 * TODO(phase-2): GET /requests/export.
 * TODO: POST /requests/{requestId}/generate-tasks and POST /requests/{requestId}/tasks
 * (tasks:create) come with the tasks step.
 */
export const adminRequestsRouter = Router();

adminRequestsRouter.get(
  '/requests',
  requirePermission('requests:view'),
  validate({ query: listAdminRequestsQuery }),
  c.list,
);
// Before /requests/:requestId so "bulk" is not read as an id.
adminRequestsRouter.post(
  '/requests/bulk',
  requirePermission('requests:change_status'),
  validate({ body: bulkBody }),
  c.bulk,
);
adminRequestsRouter.get(
  '/requests/:requestId',
  requirePermission('requests:view'),
  validate({ params: requestIdParams }),
  c.get,
);
adminRequestsRouter.patch(
  '/requests/:requestId',
  requirePermission('requests:edit'),
  validate({ params: requestIdParams, body: patchAdminRequestBody }),
  c.update,
);
adminRequestsRouter.post(
  '/requests/:requestId/status',
  requirePermission('requests:change_status'),
  validate({ params: requestIdParams, body: changeStatusBody }),
  c.changeStatus,
);
adminRequestsRouter.post(
  '/requests/:requestId/assign',
  requirePermission('requests:assign'),
  validate({ params: requestIdParams, body: assignBody }),
  c.assign,
);
adminRequestsRouter.post(
  '/requests/:requestId/hold',
  requirePermission('requests:change_status'),
  validate({ params: requestIdParams, body: reasonBody }),
  c.hold,
);
adminRequestsRouter.post(
  '/requests/:requestId/cancel',
  requirePermission('requests:change_status'),
  validate({ params: requestIdParams, body: reasonBody }),
  c.cancel,
);
adminRequestsRouter.get(
  '/requests/:requestId/history',
  requirePermission('requests:view'),
  validate({ params: requestIdParams }),
  c.history,
);
