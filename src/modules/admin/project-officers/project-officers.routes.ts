import { Router } from 'express';
import { requirePermission } from '../../../middleware/require-permission.js';
import { validate } from '../../../middleware/validate.js';
import { projectOfficersController as c } from './project-officers.controller.js';
import {
  assignOfficerBody,
  availableOfficersQuery,
  projectOfficerParams,
  projectOfficersParams,
} from './project-officers.schema.js';

/**
 * Responsible officers of a project (Prompt B8). Admin and super admin only: every route needs
 * requests:assign and projects:view_all (officers hold the first, not the second). Mounted
 * under /admin, after authenticate and requireStaff.
 */
export const projectOfficersRouter = Router();

const adminOnly = [requirePermission('requests:assign'), requirePermission('projects:view_all')];

projectOfficersRouter.get(
  '/projects/:projectId/officers',
  ...adminOnly,
  validate({ params: projectOfficersParams }),
  c.list,
);
projectOfficersRouter.post(
  '/projects/:projectId/officers',
  ...adminOnly,
  validate({ params: projectOfficersParams, body: assignOfficerBody }),
  c.assign,
);
projectOfficersRouter.delete(
  '/projects/:projectId/officers/:userId',
  ...adminOnly,
  validate({ params: projectOfficerParams }),
  c.unassign,
);
projectOfficersRouter.get(
  '/officers/available',
  ...adminOnly,
  validate({ query: availableOfficersQuery }),
  c.available,
);
