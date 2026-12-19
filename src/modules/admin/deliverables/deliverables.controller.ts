import type { Request, RequestHandler } from 'express';
import { requireUser } from '../../../common/request.js';
import type { Scope } from '../../../config/permissions.js';
import { auditContext } from '../../../middleware/audit.js';
import type { CreateDeliverableBody, PublishBody } from './deliverables.schema.js';
import { adminDeliverablesService as service } from './deliverables.service.js';

const scope = (req: Request) => req.permissionScope as Scope;
const params = (req: Request) => req.params as { requestId: string; deliverableId: string };

export const adminDeliverablesController = {
  create: (async (req, res) => {
    res
      .status(201)
      .json(
        await service.create(
          requireUser(req),
          scope(req),
          params(req).requestId,
          req.body as CreateDeliverableBody,
          auditContext(req),
        ),
      );
  }) satisfies RequestHandler,

  list: (async (req, res) => {
    res.json(
      await service.list(requireUser(req), scope(req), params(req).requestId, auditContext(req)),
    );
  }) satisfies RequestHandler,

  publish: (async (req, res) => {
    res.json(
      await service.publish(
        requireUser(req),
        scope(req),
        params(req).deliverableId,
        req.body as PublishBody,
        auditContext(req),
      ),
    );
  }) satisfies RequestHandler,

  publishAll: (async (req, res) => {
    res.json(
      await service.publishAll(
        requireUser(req),
        scope(req),
        params(req).requestId,
        req.body as PublishBody,
        auditContext(req),
      ),
    );
  }) satisfies RequestHandler,

  removeDraft: (async (req, res) => {
    await service.removeDraft(
      requireUser(req),
      scope(req),
      params(req).deliverableId,
      auditContext(req),
    );
    res.status(204).end();
  }) satisfies RequestHandler,

  content: (async (req, res) => {
    res.json(
      await service.content(
        requireUser(req),
        scope(req),
        params(req).deliverableId,
        auditContext(req),
      ),
    );
  }) satisfies RequestHandler,
};
