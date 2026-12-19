import { Router } from 'express';
import { requirePermission } from '../../../middleware/require-permission.js';
import { validate } from '../../../middleware/validate.js';
import { requestIdParams } from '../requests/requests.schema.js';
import { adminRevisionsController as c } from './revisions.controller.js';
import { decisionBody, revisionIdParams } from './revisions.schema.js';

/**
 * API_Endpoints.md "Admin > Deliverables" (revision requests, Prompt B6). Mounted under
 * /admin, after authenticate and requireStaff.
 */
export const adminRevisionsRouter = Router();

adminRevisionsRouter.get(
  '/requests/:requestId/revisions',
  requirePermission('requests:view'),
  validate({ params: requestIdParams }),
  c.listForRequest,
);
adminRevisionsRouter.get(
  '/revisions/:revisionId',
  requirePermission('requests:view'),
  validate({ params: revisionIdParams }),
  c.get,
);
adminRevisionsRouter.post(
  '/revisions/:revisionId/decision',
  requirePermission('requests:edit'),
  validate({ params: revisionIdParams, body: decisionBody }),
  c.decide,
);
