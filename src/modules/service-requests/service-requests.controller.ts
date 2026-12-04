import type { Request, RequestHandler } from 'express';
import { requireUser } from '../../common/request.js';
import { serviceRequestsService as service } from './service-requests.service.js';
import type {
  CreateRequestBody,
  EstimateRequestBody,
  ListRequestsQuery,
  PatchRequestBody,
} from './service-requests.schema.js';

const requestId = (req: Request) => (req.params as { requestId: string }).requestId;
const projectId = (req: Request) => (req.params as { projectId: string }).projectId;

export const serviceRequestsController = {
  optionsSchema: (async (req, res) => {
    res.json(await service.optionsSchema((req.params as { code: string }).code, req.language));
  }) satisfies RequestHandler,

  estimate: (async (req, res) => {
    res.json(
      await service.estimate(
        requireUser(req),
        req.permissionScope!,
        req.body as EstimateRequestBody,
      ),
    );
  }) satisfies RequestHandler,

  listForProject: (async (req, res) => {
    res.json(
      await service.listForProject(
        requireUser(req),
        req.permissionScope!,
        projectId(req),
        req.query as unknown as ListRequestsQuery,
        req.language,
        req.originalUrl,
      ),
    );
  }) satisfies RequestHandler,

  create: (async (req, res) => {
    res
      .status(201)
      .json(
        await service.create(
          requireUser(req),
          req.permissionScope!,
          projectId(req),
          req.body as CreateRequestBody,
          req.language,
        ),
      );
  }) satisfies RequestHandler,

  get: (async (req, res) => {
    res.json(
      await service.get(requireUser(req), req.permissionScope!, requestId(req), req.language),
    );
  }) satisfies RequestHandler,

  update: (async (req, res) => {
    res.json(
      await service.update(
        requireUser(req),
        req.permissionScope!,
        requestId(req),
        req.body as PatchRequestBody,
        req.language,
      ),
    );
  }) satisfies RequestHandler,

  remove: (async (req, res) => {
    await service.remove(requireUser(req), req.permissionScope!, requestId(req));
    res.status(204).end();
  }) satisfies RequestHandler,
};
