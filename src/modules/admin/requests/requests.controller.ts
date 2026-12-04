import type { Request, RequestHandler } from 'express';
import { requireUser } from '../../../common/request.js';
import type { Scope } from '../../../config/permissions.js';
import { auditContext } from '../../../middleware/audit.js';
import { adminRequestsService } from './requests.service.js';
import type {
  AssignBody,
  BulkBody,
  ChangeStatusBody,
  ListAdminRequestsQuery,
  PatchAdminRequestBody,
  ReasonBody,
} from './requests.schema.js';

const requestId = (req: Request) => (req.params as { requestId: string }).requestId;
/** Set by requirePermission on every admin route. */
const scope = (req: Request) => req.permissionScope as Scope;

export const adminRequestsController = {
  list: (async (req, res) => {
    res.json(
      await adminRequestsService.list(
        requireUser(req),
        scope(req),
        req.query as unknown as ListAdminRequestsQuery,
        req.originalUrl,
      ),
    );
  }) satisfies RequestHandler,

  get: (async (req, res) => {
    res.json(await adminRequestsService.get(requireUser(req), scope(req), requestId(req)));
  }) satisfies RequestHandler,

  update: (async (req, res) => {
    res.json(
      await adminRequestsService.update(
        requireUser(req),
        scope(req),
        requestId(req),
        req.body as PatchAdminRequestBody,
        auditContext(req),
      ),
    );
  }) satisfies RequestHandler,

  changeStatus: (async (req, res) => {
    res.json(
      await adminRequestsService.changeStatus(
        requireUser(req),
        scope(req),
        requestId(req),
        req.body as ChangeStatusBody,
        auditContext(req),
      ),
    );
  }) satisfies RequestHandler,

  hold: (async (req, res) => {
    res.json(
      await adminRequestsService.hold(
        requireUser(req),
        scope(req),
        requestId(req),
        (req.body as ReasonBody).reason,
        auditContext(req),
      ),
    );
  }) satisfies RequestHandler,

  cancel: (async (req, res) => {
    res.json(
      await adminRequestsService.cancel(
        requireUser(req),
        scope(req),
        requestId(req),
        (req.body as ReasonBody).reason,
        auditContext(req),
      ),
    );
  }) satisfies RequestHandler,

  assign: (async (req, res) => {
    res.json(
      await adminRequestsService.assign(
        requireUser(req),
        scope(req),
        requestId(req),
        req.body as AssignBody,
        auditContext(req),
      ),
    );
  }) satisfies RequestHandler,

  history: (async (req, res) => {
    res.json(await adminRequestsService.history(requireUser(req), scope(req), requestId(req)));
  }) satisfies RequestHandler,

  bulk: (async (req, res) => {
    res.json(
      await adminRequestsService.bulk(
        requireUser(req),
        scope(req),
        req.body as BulkBody,
        auditContext(req),
      ),
    );
  }) satisfies RequestHandler,
};
