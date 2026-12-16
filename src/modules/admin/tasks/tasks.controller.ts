import type { Request, RequestHandler } from 'express';
import { requireUser } from '../../../common/request.js';
import type { Scope } from '../../../config/permissions.js';
import { auditContext } from '../../../middleware/audit.js';
import { adminTasksService } from './tasks.service.js';
import type {
  AddTaskBody,
  AssignTaskBody,
  CancelTaskBody,
  ListTasksQuery,
  PatchTaskBody,
  TaskStatusBody,
} from './tasks.schema.js';

const taskId = (req: Request) => (req.params as { taskId: string }).taskId;
const requestId = (req: Request) => (req.params as { requestId: string }).requestId;
/** Set by requirePermission on every admin route. */
const scope = (req: Request) => req.permissionScope as Scope;

export const adminTasksController = {
  list: (async (req, res) => {
    res.json(
      await adminTasksService.list(
        requireUser(req),
        scope(req),
        req.query as unknown as ListTasksQuery,
        req.originalUrl,
      ),
    );
  }) satisfies RequestHandler,

  get: (async (req, res) => {
    res.json(await adminTasksService.get(requireUser(req), scope(req), taskId(req)));
  }) satisfies RequestHandler,

  work: (async (req, res) => {
    res.json(await adminTasksService.work(requireUser(req), taskId(req)));
  }) satisfies RequestHandler,

  generate: (async (req, res) => {
    res
      .status(201)
      .json(
        await adminTasksService.generate(
          requireUser(req),
          scope(req),
          requestId(req),
          auditContext(req),
        ),
      );
  }) satisfies RequestHandler,

  add: (async (req, res) => {
    res
      .status(201)
      .json(
        await adminTasksService.add(
          requireUser(req),
          scope(req),
          requestId(req),
          req.body as AddTaskBody,
          auditContext(req),
        ),
      );
  }) satisfies RequestHandler,

  update: (async (req, res) => {
    res.json(
      await adminTasksService.update(
        requireUser(req),
        scope(req),
        taskId(req),
        req.body as PatchTaskBody,
        auditContext(req),
      ),
    );
  }) satisfies RequestHandler,

  assign: (async (req, res) => {
    res.json(
      await adminTasksService.assign(
        requireUser(req),
        scope(req),
        taskId(req),
        req.body as AssignTaskBody,
        auditContext(req),
        { reassign: false },
      ),
    );
  }) satisfies RequestHandler,

  reassign: (async (req, res) => {
    res.json(
      await adminTasksService.assign(
        requireUser(req),
        scope(req),
        taskId(req),
        req.body as AssignTaskBody,
        auditContext(req),
        { reassign: true },
      ),
    );
  }) satisfies RequestHandler,

  changeStatus: (async (req, res) => {
    res.json(
      await adminTasksService.changeStatus(
        requireUser(req),
        taskId(req),
        req.body as TaskStatusBody,
        auditContext(req),
      ),
    );
  }) satisfies RequestHandler,

  cancel: (async (req, res) => {
    res.json(
      await adminTasksService.cancel(
        requireUser(req),
        scope(req),
        taskId(req),
        (req.body as CancelTaskBody | undefined)?.reason,
        auditContext(req),
      ),
    );
  }) satisfies RequestHandler,
};
