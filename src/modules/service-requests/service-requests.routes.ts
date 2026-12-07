import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate.js';
import { noStore } from '../../middleware/cache-control.js';
import { requireClient } from '../../middleware/require-client.js';
import { requirePermission } from '../../middleware/require-permission.js';
import { optionalIdempotency } from '../../middleware/idempotency.js';
import { validate } from '../../middleware/validate.js';
import { projectIdParams } from '../projects/projects.schema.js';
import { serviceRequestsController as c } from './service-requests.controller.js';
import {
  createRequestBody,
  estimateRequestBody,
  listRequestsQuery,
  patchRequestBody,
  requestIdParams,
  serviceCodeParams,
} from './service-requests.schema.js';

/**
 * API_Endpoints.md, Client Portal > Services and estimates (project wizard), Phase 1.
 * Clients only. Mounted at the API root: paths start with /services, /service-requests
 * and /projects/:projectId/service-requests.
 */
export const serviceRequestsRouter = Router();

const signedInClient = [authenticate, requireClient, noStore];
const view = [...signedInClient, requirePermission('requests:view')];
const change = [...signedInClient, requirePermission('requests:create')];

serviceRequestsRouter.get(
  '/services/:code/options-schema',
  ...view,
  validate({ params: serviceCodeParams }),
  c.optionsSchema,
);
serviceRequestsRouter.post(
  '/service-requests/estimate',
  ...view,
  validate({ body: estimateRequestBody }),
  c.estimate,
);

serviceRequestsRouter.get(
  '/projects/:projectId/service-requests',
  ...view,
  validate({ params: projectIdParams, query: listRequestsQuery }),
  c.listForProject,
);
serviceRequestsRouter.post(
  '/projects/:projectId/service-requests',
  ...change,
  validate({ params: projectIdParams, body: createRequestBody }),
  optionalIdempotency('POST /projects/{projectId}/service-requests'),
  c.create,
);
// TODO(phase-2): POST /projects/:projectId/service-requests/apply-options.

serviceRequestsRouter.get(
  '/service-requests/:requestId',
  ...view,
  validate({ params: requestIdParams }),
  c.get,
);
serviceRequestsRouter.patch(
  '/service-requests/:requestId',
  ...change,
  validate({ params: requestIdParams, body: patchRequestBody }),
  c.update,
);
serviceRequestsRouter.delete(
  '/service-requests/:requestId',
  ...change,
  validate({ params: requestIdParams }),
  c.remove,
);
