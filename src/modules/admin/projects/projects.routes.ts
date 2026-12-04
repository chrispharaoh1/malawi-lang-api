import { Router } from 'express';
import { requirePermission } from '../../../middleware/require-permission.js';
import { validate } from '../../../middleware/validate.js';
import { createRequestBody } from '../../service-requests/service-requests.schema.js';
import { adminProjectsController as c } from './projects.controller.js';
import {
  createAdminProjectBody,
  listAdminProjectsQuery,
  patchAdminProjectBody,
  projectIdParams,
  projectStatusBody,
  startStaffUploadBody,
} from './projects.schema.js';

/**
 * API_Endpoints.md "Admin > Projects" (Phase 1). Mounted under /admin, after authenticate
 * and requireStaff. POST /projects/{id}/quotes is in the admin quotes module.
 */
export const adminProjectsRouter = Router();

adminProjectsRouter.get(
  '/projects',
  requirePermission('requests:view'),
  validate({ query: listAdminProjectsQuery }),
  c.list,
);
adminProjectsRouter.post(
  '/projects',
  requirePermission('requests:create'),
  validate({ body: createAdminProjectBody }),
  c.create,
);
adminProjectsRouter.get(
  '/projects/:projectId',
  requirePermission('requests:view'),
  validate({ params: projectIdParams }),
  c.get,
);
adminProjectsRouter.patch(
  '/projects/:projectId',
  requirePermission('requests:edit'),
  validate({ params: projectIdParams, body: patchAdminProjectBody }),
  c.update,
);
adminProjectsRouter.post(
  '/projects/:projectId/status',
  requirePermission('requests:change_status'),
  validate({ params: projectIdParams, body: projectStatusBody }),
  c.changeStatus,
);
adminProjectsRouter.post(
  '/projects/:projectId/service-requests',
  requirePermission('requests:create'),
  validate({ params: projectIdParams, body: createRequestBody }),
  c.addRequest,
);
adminProjectsRouter.post(
  '/projects/:projectId/files',
  requirePermission('requests:edit'),
  validate({ params: projectIdParams, body: startStaffUploadBody }),
  c.startUpload,
);
