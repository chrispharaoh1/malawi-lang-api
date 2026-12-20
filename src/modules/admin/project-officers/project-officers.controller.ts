import type { Request, RequestHandler } from 'express';
import { requireUser } from '../../../common/request.js';
import { auditContext } from '../../../middleware/audit.js';
import type { AssignOfficerBody, AvailableOfficersQuery } from './project-officers.schema.js';
import { projectOfficersService as service } from './project-officers.service.js';

const params = (req: Request) => req.params as { projectId: string; userId: string };

export const projectOfficersController = {
  list: (async (req, res) => {
    res.json(await service.list(requireUser(req), params(req).projectId));
  }) satisfies RequestHandler,

  /** 201 when the officer was added, 200 when they already were on the project. */
  assign: (async (req, res) => {
    const result = await service.assign(
      requireUser(req),
      params(req).projectId,
      req.body as AssignOfficerBody,
      auditContext(req),
    );
    res.status(result.created ? 201 : 200).json(result);
  }) satisfies RequestHandler,

  unassign: (async (req, res) => {
    const { projectId, userId } = params(req);
    await service.unassign(requireUser(req), projectId, userId, auditContext(req));
    res.status(204).end();
  }) satisfies RequestHandler,

  available: (async (req, res) => {
    res.json(
      await service.available(
        requireUser(req),
        req.query as unknown as AvailableOfficersQuery,
        req.originalUrl,
      ),
    );
  }) satisfies RequestHandler,
};
