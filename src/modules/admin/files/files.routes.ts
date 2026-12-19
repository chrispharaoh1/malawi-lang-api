import { Router } from 'express';
import { requirePermission } from '../../../middleware/require-permission.js';
import { validate } from '../../../middleware/validate.js';
import { fileIdParams, rescanBody } from './files.schema.js';
import { adminFilesController as c } from './files.controller.js';

/**
 * API_Endpoints.md "Admin > Files" (Prompt B7). Mounted under /admin, after authenticate and
 * requireStaff. There is no files:manage permission: rescanning needs files:download, and the
 * file must be one the staff member may download (scope all, or a project in their scope).
 */
export const adminFilesRouter = Router();

adminFilesRouter.post(
  '/files/:fileId/rescan',
  requirePermission('files:download'),
  validate({ params: fileIdParams, body: rescanBody }),
  c.rescan,
);
