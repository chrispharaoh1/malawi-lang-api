import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate.js';
import { noStore } from '../../middleware/cache-control.js';
import { requireClient } from '../../middleware/require-client.js';
import { requirePermission } from '../../middleware/require-permission.js';
import { optionalIdempotency } from '../../middleware/idempotency.js';
import { validate } from '../../middleware/validate.js';
import { projectsController as c } from './projects.controller.js';
import {
  cancelProjectBody,
  createProjectBody,
  listProjectsQuery,
  patchProjectBody,
  projectIdParams,
  submitProjectBody,
} from './projects.schema.js';

/**
 * API_Endpoints.md, Client Portal > Projects (Phase 1). Clients only.
 * Reads need requests:view, changes requests:create. A client sees their own projects and
 * (scope org) their organisation's; only the creator may change a project.
 */
export const projectsRouter = Router();

// Per route, not router.use: other modules also serve paths under /projects (files, requests).
const signedInClient = [authenticate, requireClient, noStore];
const view = [...signedInClient, requirePermission('requests:view')];
const change = [...signedInClient, requirePermission('requests:create')];
const byId = validate({ params: projectIdParams });

projectsRouter.get('/', ...view, validate({ query: listProjectsQuery }), c.list);
projectsRouter.post(
  '/',
  ...change,
  validate({ body: createProjectBody }),
  optionalIdempotency('POST /projects'),
  c.create,
);
projectsRouter.get('/:projectId', ...view, byId, c.get);
projectsRouter.patch(
  '/:projectId',
  ...change,
  validate({ params: projectIdParams, body: patchProjectBody }),
  c.update,
);
projectsRouter.delete('/:projectId', ...change, byId, c.remove);
projectsRouter.post(
  '/:projectId/submit',
  ...change,
  validate({ params: projectIdParams, body: submitProjectBody }),
  optionalIdempotency('POST /projects/{projectId}/submit'),
  c.submit,
);
projectsRouter.post(
  '/:projectId/cancel',
  ...change,
  validate({ params: projectIdParams, body: cancelProjectBody }),
  c.cancel,
);
// TODO(phase-2): POST /projects/:projectId/duplicate (new draft from this project).
projectsRouter.get('/:projectId/timeline', ...view, byId, c.timeline);
projectsRouter.get('/:projectId/summary', ...view, byId, c.summary);
