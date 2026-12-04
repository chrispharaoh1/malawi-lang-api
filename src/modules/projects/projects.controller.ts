import type { Request, RequestHandler } from 'express';
import { requireUser } from '../../common/request.js';
import { auditContext } from '../../middleware/audit.js';
import { projectsService } from './projects.service.js';
import type {
  CancelProjectBody,
  CreateProjectBody,
  ListProjectsQuery,
  PatchProjectBody,
  SubmitProjectBody,
} from './projects.schema.js';

const projectId = (req: Request) => (req.params as { projectId: string }).projectId;

export const projectsController = {
  list: (async (req, res) => {
    res.json(
      await projectsService.list(
        requireUser(req),
        req.permissionScope!,
        req.query as unknown as ListProjectsQuery,
        req.language,
        req.originalUrl,
      ),
    );
  }) satisfies RequestHandler,

  create: (async (req, res) => {
    res
      .status(201)
      .json(
        await projectsService.create(requireUser(req), req.body as CreateProjectBody, req.language),
      );
  }) satisfies RequestHandler,

  get: (async (req, res) => {
    res.json(
      await projectsService.get(
        requireUser(req),
        req.permissionScope!,
        projectId(req),
        req.language,
      ),
    );
  }) satisfies RequestHandler,

  update: (async (req, res) => {
    res.json(
      await projectsService.update(
        requireUser(req),
        req.permissionScope!,
        projectId(req),
        req.body as PatchProjectBody,
        req.language,
      ),
    );
  }) satisfies RequestHandler,

  remove: (async (req, res) => {
    await projectsService.remove(requireUser(req), req.permissionScope!, projectId(req));
    res.status(204).end();
  }) satisfies RequestHandler,

  submit: (async (req, res) => {
    res.json(
      await projectsService.submit(
        requireUser(req),
        req.permissionScope!,
        projectId(req),
        req.body as SubmitProjectBody,
        auditContext(req),
        req.language,
      ),
    );
  }) satisfies RequestHandler,

  cancel: (async (req, res) => {
    res.json(
      await projectsService.cancel(
        requireUser(req),
        req.permissionScope!,
        projectId(req),
        req.body as CancelProjectBody,
        auditContext(req),
        req.language,
      ),
    );
  }) satisfies RequestHandler,

  timeline: (async (req, res) => {
    res.json(
      await projectsService.timeline(
        requireUser(req),
        req.permissionScope!,
        projectId(req),
        req.language,
      ),
    );
  }) satisfies RequestHandler,

  summary: (async (req, res) => {
    res.json(
      await projectsService.summary(
        requireUser(req),
        req.permissionScope!,
        projectId(req),
        req.language,
      ),
    );
  }) satisfies RequestHandler,
};
