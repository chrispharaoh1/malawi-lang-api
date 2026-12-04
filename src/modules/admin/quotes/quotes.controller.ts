import type { Request, RequestHandler } from 'express';
import { requireUser } from '../../../common/request.js';
import type { Scope } from '../../../config/permissions.js';
import { auditContext } from '../../../middleware/audit.js';
import { adminQuotesService } from './quotes.service.js';
import type { CreateQuoteBody, ListAdminQuotesQuery, PatchQuoteBody } from './quotes.schema.js';

const quoteId = (req: Request) => (req.params as { quoteId: string }).quoteId;
const scope = (req: Request) => req.permissionScope as Scope;

export const adminQuotesController = {
  list: (async (req, res) => {
    res.json(
      await adminQuotesService.list(
        requireUser(req),
        scope(req),
        req.query as unknown as ListAdminQuotesQuery,
        req.originalUrl,
      ),
    );
  }) satisfies RequestHandler,

  create: (async (req, res) => {
    res
      .status(201)
      .json(
        await adminQuotesService.create(
          requireUser(req),
          scope(req),
          (req.params as { projectId: string }).projectId,
          req.body as CreateQuoteBody,
          auditContext(req),
        ),
      );
  }) satisfies RequestHandler,

  get: (async (req, res) => {
    res.json(await adminQuotesService.get(requireUser(req), scope(req), quoteId(req)));
  }) satisfies RequestHandler,

  update: (async (req, res) => {
    res.json(
      await adminQuotesService.update(
        requireUser(req),
        scope(req),
        quoteId(req),
        req.body as PatchQuoteBody,
        auditContext(req),
      ),
    );
  }) satisfies RequestHandler,

  send: (async (req, res) => {
    res.json(
      await adminQuotesService.send(requireUser(req), scope(req), quoteId(req), auditContext(req)),
    );
  }) satisfies RequestHandler,

  revise: (async (req, res) => {
    res
      .status(201)
      .json(
        await adminQuotesService.revise(
          requireUser(req),
          scope(req),
          quoteId(req),
          auditContext(req),
        ),
      );
  }) satisfies RequestHandler,

  remove: (async (req, res) => {
    await adminQuotesService.remove(requireUser(req), scope(req), quoteId(req), auditContext(req));
    res.status(204).end();
  }) satisfies RequestHandler,
};
