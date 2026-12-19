import type { Request, RequestHandler } from 'express';
import { requireUser } from '../../../common/request.js';
import type { Scope } from '../../../config/permissions.js';
import { auditContext } from '../../../middleware/audit.js';
import type { DecisionBody } from './revisions.schema.js';
import { adminRevisionsService as service } from './revisions.service.js';

const scope = (req: Request) => req.permissionScope as Scope;
const params = (req: Request) => req.params as { requestId: string; revisionId: string };

export const adminRevisionsController = {
  listForRequest: (async (req, res) => {
    res.json(await service.listForRequest(requireUser(req), scope(req), params(req).requestId));
  }) satisfies RequestHandler,

  get: (async (req, res) => {
    res.json(await service.get(requireUser(req), scope(req), params(req).revisionId));
  }) satisfies RequestHandler,

  decide: (async (req, res) => {
    res.json(
      await service.decide(
        requireUser(req),
        scope(req),
        params(req).revisionId,
        req.body as DecisionBody,
        auditContext(req),
      ),
    );
  }) satisfies RequestHandler,
};
