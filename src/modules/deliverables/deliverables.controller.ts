import type { Request, RequestHandler } from 'express';
import { requireUser } from '../../common/request.js';
import { auditContext } from '../../middleware/audit.js';
import { deliverablesService as service } from './deliverables.service.js';
import type {
  CommentBody,
  CreateRevisionBody,
  ListDeliverablesQuery,
  ListRevisionsQuery,
  PatchCommentBody,
} from './deliverables.schema.js';

const param = (req: Request, name: string) => (req.params as Record<string, string>)[name];

export const deliverablesController = {
  listForRequest: (async (req, res) => {
    res.json(
      await service.listForRequest(
        requireUser(req),
        req.permissionScope!,
        param(req, 'requestId'),
        req.query as unknown as ListDeliverablesQuery,
        req.originalUrl,
      ),
    );
  }) satisfies RequestHandler,

  get: (async (req, res) => {
    res.json(
      await service.get(requireUser(req), req.permissionScope!, param(req, 'deliverableId')),
    );
  }) satisfies RequestHandler,

  content: (async (req, res) => {
    res.json(
      await service.content(requireUser(req), req.permissionScope!, param(req, 'deliverableId')),
    );
  }) satisfies RequestHandler,

  download: (async (req, res) => {
    res.json(
      await service.download(
        requireUser(req),
        req.permissionScope!,
        param(req, 'deliverableId'),
        auditContext(req),
      ),
    );
  }) satisfies RequestHandler,

  approve: (async (req, res) => {
    res.json(
      await service.approve(
        requireUser(req),
        req.permissionScope!,
        param(req, 'deliverableId'),
        auditContext(req),
      ),
    );
  }) satisfies RequestHandler,

  requestRevision: (async (req, res) => {
    res
      .status(201)
      .json(
        await service.requestRevision(
          requireUser(req),
          req.permissionScope!,
          param(req, 'deliverableId'),
          req.body as CreateRevisionBody,
          auditContext(req),
        ),
      );
  }) satisfies RequestHandler,

  listRevisions: (async (req, res) => {
    res.json(
      await service.listRevisions(
        requireUser(req),
        req.permissionScope!,
        param(req, 'deliverableId'),
        req.query as unknown as ListRevisionsQuery,
        req.originalUrl,
      ),
    );
  }) satisfies RequestHandler,

  getRevision: (async (req, res) => {
    res.json(
      await service.getRevision(requireUser(req), req.permissionScope!, param(req, 'revisionId')),
    );
  }) satisfies RequestHandler,

  addComment: (async (req, res) => {
    res
      .status(201)
      .json(
        await service.addComment(
          requireUser(req),
          req.permissionScope!,
          param(req, 'revisionId'),
          req.body as CommentBody,
        ),
      );
  }) satisfies RequestHandler,

  patchComment: (async (req, res) => {
    res.json(
      await service.patchComment(
        requireUser(req),
        req.permissionScope!,
        param(req, 'commentId'),
        req.body as PatchCommentBody,
      ),
    );
  }) satisfies RequestHandler,
};
