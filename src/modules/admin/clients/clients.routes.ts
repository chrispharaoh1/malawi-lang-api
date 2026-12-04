import { Router } from 'express';
import { requirePermission } from '../../../middleware/require-permission.js';
import { validate } from '../../../middleware/validate.js';
import { adminClientsController as c } from './clients.controller.js';
import {
  clientIdParams,
  clientInvoicesQuery,
  clientProjectsQuery,
  createClientBody,
  listClientsQuery,
  patchClientBody,
} from './clients.schema.js';

/**
 * API_Endpoints.md "Clients and organisations" (Phase 1). Mounted under /admin, after
 * authenticate and requireStaff. Notes and tags on clients: /admin/clients/{id}/notes and
 * /tags (tags-notes module).
 * TODO(phase-2): DELETE /clients/{userId}, /organisations (list, create, detail, edit).
 */
export const adminClientsRouter = Router();

adminClientsRouter.get(
  '/clients',
  requirePermission('clients:view'),
  validate({ query: listClientsQuery }),
  c.list,
);
adminClientsRouter.post(
  '/clients',
  requirePermission('clients:create'),
  validate({ body: createClientBody }),
  c.create,
);
adminClientsRouter.get(
  '/clients/:userId',
  requirePermission('clients:view'),
  validate({ params: clientIdParams }),
  c.get,
);
adminClientsRouter.patch(
  '/clients/:userId',
  requirePermission('clients:edit'),
  validate({ params: clientIdParams, body: patchClientBody }),
  c.update,
);
adminClientsRouter.get(
  '/clients/:userId/projects',
  requirePermission('clients:view'),
  validate({ params: clientIdParams, query: clientProjectsQuery }),
  c.projects,
);
adminClientsRouter.get(
  '/clients/:userId/invoices',
  requirePermission('finance:view'),
  validate({ params: clientIdParams, query: clientInvoicesQuery }),
  c.invoices,
);
