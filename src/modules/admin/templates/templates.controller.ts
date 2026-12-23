import type { Request, RequestHandler } from 'express';
import { requireUser } from '../../../common/request.js';
import { auditContext } from '../../../middleware/audit.js';
import { adminTemplatesService as service } from './templates.service.js';
import type {
  CreateTemplateBody,
  ListTemplatesQuery,
  PatchTemplateBody,
  PreviewTemplateBody,
  ResetTemplateBody,
  VersionsQuery,
} from './templates.schema.js';

const id = (req: Request) => (req.params as { id: string }).id;
const query = <T>(req: Request) => req.query as unknown as T;

export const adminTemplatesController = {
  list: (async (req, res) => {
    res.json(await service.list(query<ListTemplatesQuery>(req)));
  }) satisfies RequestHandler,
  events: ((_req, res) => {
    res.json(service.events());
  }) satisfies RequestHandler,
  get: (async (req, res) => {
    res.json(await service.get(id(req)));
  }) satisfies RequestHandler,
  create: (async (req, res) => {
    res
      .status(201)
      .json(
        await service.create(requireUser(req), req.body as CreateTemplateBody, auditContext(req)),
      );
  }) satisfies RequestHandler,
  update: (async (req, res) => {
    res.json(
      await service.update(
        requireUser(req),
        id(req),
        req.body as PatchTemplateBody,
        auditContext(req),
      ),
    );
  }) satisfies RequestHandler,
  preview: ((req, res) => {
    res.json(service.preview(req.body as PreviewTemplateBody));
  }) satisfies RequestHandler,
  test: (async (req, res) => {
    res.json(await service.test(requireUser(req), id(req), auditContext(req)));
  }) satisfies RequestHandler,
  reset: (async (req, res) => {
    res.json(
      await service.reset(
        requireUser(req),
        id(req),
        req.body as ResetTemplateBody,
        auditContext(req),
      ),
    );
  }) satisfies RequestHandler,
  versions: (async (req, res) => {
    res.json(await service.versions(id(req), query<VersionsQuery>(req), req.originalUrl));
  }) satisfies RequestHandler,
};
