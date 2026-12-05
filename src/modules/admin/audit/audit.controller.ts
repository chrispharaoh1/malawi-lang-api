import type { Request, RequestHandler } from 'express';
import { requireUser } from '../../../common/request.js';
import type { Scope } from '../../../config/permissions.js';
import type { ListAuditLogsQuery } from './audit.schema.js';
import { adminAuditService as service } from './audit.service.js';

const scope = (req: Request) => req.permissionScope as Scope;

export const adminAuditController = {
  list: (async (req, res) => {
    res.json(
      await service.list(
        requireUser(req),
        scope(req),
        req.query as unknown as ListAuditLogsQuery,
        req.originalUrl,
      ),
    );
  }) satisfies RequestHandler,
  get: (async (req, res) => {
    res.json(
      await service.get(requireUser(req), scope(req), (req.params as { logId: string }).logId),
    );
  }) satisfies RequestHandler,
};
