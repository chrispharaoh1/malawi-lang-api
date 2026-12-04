import type { Request, RequestHandler } from 'express';
import { requireUser } from '../../../common/request.js';
import type { Scope } from '../../../config/permissions.js';
import { auditContext } from '../../../middleware/audit.js';
import type { CreateRequestBody } from '../../service-requests/service-requests.schema.js';
import { adminProjectsService } from './projects.service.js';
import type {
  CreateAdminProjectBody,
  ListAdminProjectsQuery,
  PatchAdminProjectBody,
  ProjectStatusBody,
  StartStaffUploadBody,
} from './projects.schema.js';

const projectId = (req: Request) => (req.params as { projectId: string }).projectId;
const scope = (req: Request) => req.permissionScope as Scope;

export const adminProjectsController = {
  list: (async (req, res) => {
    res.json(
      await adminProjectsService.list(
        requireUser(req),
        scope(req),
        req.query as unknown as ListAdminProjectsQuery,
        req.originalUrl,
      ),
    );
  }) satisfies RequestHandler,

  create: (async (req, res) => {
    res
      .status(201)
      .json(
        await adminProjectsService.create(
          requireUser(req),
          scope(req),
          req.body as CreateAdminProjectBody,
          auditContext(req),
        ),
      );
  }) satisfies RequestHandler,

  get: (async (req, res) => {
    res.json(await adminProjectsService.get(requireUser(req), scope(req), projectId(req)));
  }) satisfies RequestHandler,

  update: (async (req, res) => {
    res.json(
      await adminProjectsService.update(
        requireUser(req),
        scope(req),
        projectId(req),
        req.body as PatchAdminProjectBody,
        auditContext(req),
      ),
    );
  }) satisfies RequestHandler,

  changeStatus: (async (req, res) => {
    res.json(
      await adminProjectsService.changeStatus(
        requireUser(req),
        scope(req),
        projectId(req),
        req.body as ProjectStatusBody,
        auditContext(req),
      ),
    );
  }) satisfies RequestHandler,

  addRequest: (async (req, res) => {
    res
      .status(201)
      .json(
        await adminProjectsService.addRequest(
          requireUser(req),
          scope(req),
          projectId(req),
          req.body as CreateRequestBody,
          auditContext(req),
        ),
      );
  }) satisfies RequestHandler,

  startUpload: (async (req, res) => {
    res
      .status(201)
      .json(
        await adminProjectsService.startUpload(
          requireUser(req),
          scope(req),
          projectId(req),
          req.body as StartStaffUploadBody,
          auditContext(req),
        ),
      );
  }) satisfies RequestHandler,
};
