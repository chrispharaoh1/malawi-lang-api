import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate.js';
import { noStore } from '../../middleware/cache-control.js';
import { requireClient } from '../../middleware/require-client.js';
import { requirePermission } from '../../middleware/require-permission.js';
import { validate } from '../../middleware/validate.js';
import { requestIdParams } from '../service-requests/service-requests.schema.js';
import { deliverablesController as c } from './deliverables.controller.js';
import {
  commentBody,
  commentIdParams,
  createRevisionBody,
  deliverableIdParams,
  emptyBody,
  listDeliverablesQuery,
  listRevisionsQuery,
  patchCommentBody,
  revisionIdParams,
} from './deliverables.schema.js';

/**
 * API_Endpoints.md, Client Portal > Deliverables and revisions (Phase 1). Clients only.
 * Mounted at the API root: /service-requests/:requestId/deliverables, /deliverables/...,
 * /revisions/... Seeing uses the requests:view scope (own or organisation); approving and
 * revisions also need the project creator or an organisation owner, manager or billing
 * member (checked in the service).
 */
export const deliverablesRouter = Router();

const client = [authenticate, requireClient, noStore, requirePermission('requests:view')];
const deliverable = validate({ params: deliverableIdParams });

deliverablesRouter.get(
  '/service-requests/:requestId/deliverables',
  ...client,
  validate({ params: requestIdParams, query: listDeliverablesQuery }),
  c.listForRequest,
);
deliverablesRouter.get('/deliverables/:deliverableId', ...client, deliverable, c.get);
deliverablesRouter.get('/deliverables/:deliverableId/content', ...client, deliverable, c.content);
deliverablesRouter.get('/deliverables/:deliverableId/download', ...client, deliverable, c.download);
deliverablesRouter.post(
  '/deliverables/:deliverableId/approve',
  ...client,
  validate({ params: deliverableIdParams, body: emptyBody }),
  c.approve,
);
deliverablesRouter.post(
  '/deliverables/:deliverableId/revisions',
  ...client,
  validate({ params: deliverableIdParams, body: createRevisionBody }),
  c.requestRevision,
);
deliverablesRouter.get(
  '/deliverables/:deliverableId/revisions',
  ...client,
  validate({ params: deliverableIdParams, query: listRevisionsQuery }),
  c.listRevisions,
);
deliverablesRouter.patch(
  '/revisions/comments/:commentId',
  ...client,
  validate({ params: commentIdParams, body: patchCommentBody }),
  c.patchComment,
);
deliverablesRouter.get(
  '/revisions/:revisionId',
  ...client,
  validate({ params: revisionIdParams }),
  c.getRevision,
);
deliverablesRouter.post(
  '/revisions/:revisionId/comments',
  ...client,
  validate({ params: revisionIdParams, body: commentBody }),
  c.addComment,
);
