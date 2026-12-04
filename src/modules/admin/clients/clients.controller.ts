import type { Request, RequestHandler } from 'express';
import { requireUser } from '../../../common/request.js';
import type { Scope } from '../../../config/permissions.js';
import { auditContext } from '../../../middleware/audit.js';
import type {
  ClientInvoicesQuery,
  ClientProjectsQuery,
  CreateClientBody,
  ListClientsQuery,
  PatchClientBody,
} from './clients.schema.js';
import { adminClientsService } from './clients.service.js';

const userId = (req: Request) => (req.params as { userId: string }).userId;
/** Set by requirePermission on every admin route. */
const scope = (req: Request) => req.permissionScope as Scope;

export const adminClientsController = {
  list: (async (req, res) => {
    res.json(
      await adminClientsService.list(
        requireUser(req),
        scope(req),
        req.query as unknown as ListClientsQuery,
        req.originalUrl,
      ),
    );
  }) satisfies RequestHandler,

  create: (async (req, res) => {
    res
      .status(201)
      .json(
        await adminClientsService.create(
          requireUser(req),
          req.body as CreateClientBody,
          auditContext(req),
        ),
      );
  }) satisfies RequestHandler,

  get: (async (req, res) => {
    res.json(await adminClientsService.get(requireUser(req), scope(req), userId(req)));
  }) satisfies RequestHandler,

  update: (async (req, res) => {
    res.json(
      await adminClientsService.update(
        requireUser(req),
        scope(req),
        userId(req),
        req.body as PatchClientBody,
        auditContext(req),
      ),
    );
  }) satisfies RequestHandler,

  projects: (async (req, res) => {
    res.json(
      await adminClientsService.projects(
        requireUser(req),
        scope(req),
        userId(req),
        req.query as unknown as ClientProjectsQuery,
        req.originalUrl,
      ),
    );
  }) satisfies RequestHandler,

  invoices: (async (req, res) => {
    res.json(
      await adminClientsService.invoices(
        requireUser(req),
        scope(req),
        userId(req),
        req.query as unknown as ClientInvoicesQuery,
        req.originalUrl,
      ),
    );
  }) satisfies RequestHandler,
};
