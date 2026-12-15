import type { Request, RequestHandler } from 'express';
import { requireUser } from '../../common/request.js';
import { auditContext } from '../../middleware/audit.js';
import type { ListWorkTasksQuery, PatchProfileBody } from './work.schema.js';
import { workService } from './work.service.js';

const taskId = (req: Request) => (req.params as { taskId: string }).taskId;

export const workController = {
  dashboard: (async (req, res) => {
    res.json(await workService.dashboard(requireUser(req)));
  }) satisfies RequestHandler,

  list: (async (req, res) => {
    res.json(
      await workService.list(
        requireUser(req),
        req.query as unknown as ListWorkTasksQuery,
        req.originalUrl,
        req.language,
      ),
    );
  }) satisfies RequestHandler,

  get: (async (req, res) => {
    res.json(await workService.get(requireUser(req), taskId(req), req.language));
  }) satisfies RequestHandler,

  start: (async (req, res) => {
    res.json(await workService.start(requireUser(req), taskId(req), auditContext(req)));
  }) satisfies RequestHandler,

  submit: (async (req, res) => {
    res.json(await workService.submit(requireUser(req), taskId(req), auditContext(req)));
  }) satisfies RequestHandler,

  files: (async (req, res) => {
    res.json(await workService.files(requireUser(req), taskId(req), auditContext(req)));
  }) satisfies RequestHandler,

  brief: (async (req, res) => {
    res.json(await workService.brief(requireUser(req), taskId(req)));
  }) satisfies RequestHandler,

  profile: (async (req, res) => {
    res.json(await workService.profile(requireUser(req)));
  }) satisfies RequestHandler,

  updateProfile: (async (req, res) => {
    res.json(
      await workService.updateProfile(
        requireUser(req),
        req.body as PatchProfileBody,
        auditContext(req),
      ),
    );
  }) satisfies RequestHandler,
};
