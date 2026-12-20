import type { Request, RequestHandler } from 'express';
import { requireUser } from '../../common/request.js';
import { auditContext } from '../../middleware/audit.js';
import type {
  BulkCuesBody,
  InsertCueBody,
  PatchCueBody,
  SubtitleExportQuery,
} from './subtitles.schema.js';
import { subtitlesService as service } from './subtitles.service.js';

const params = (req: Request) => req.params as { taskId: string; trackId: string; cueId: string };

export const subtitlesController = {
  open: (async (req, res) => {
    res.json(await service.openForTask(requireUser(req), params(req).taskId, auditContext(req)));
  }) satisfies RequestHandler,

  transcriptImport: (async (req, res) => {
    res.json(await service.transcriptImport(requireUser(req), params(req).trackId));
  }) satisfies RequestHandler,

  bulkSave: (async (req, res) => {
    res.json(
      await service.bulkSave(requireUser(req), params(req).trackId, req.body as BulkCuesBody),
    );
  }) satisfies RequestHandler,

  insertCue: (async (req, res) => {
    res
      .status(201)
      .json(
        await service.insertCue(requireUser(req), params(req).trackId, req.body as InsertCueBody),
      );
  }) satisfies RequestHandler,

  updateCue: (async (req, res) => {
    const { trackId, cueId } = params(req);
    res.json(await service.updateCue(requireUser(req), trackId, cueId, req.body as PatchCueBody));
  }) satisfies RequestHandler,

  deleteCue: (async (req, res) => {
    const { trackId, cueId } = params(req);
    res.json(await service.deleteCue(requireUser(req), trackId, cueId));
  }) satisfies RequestHandler,

  check: (async (req, res) => {
    res.json(await service.check(requireUser(req), params(req).trackId));
  }) satisfies RequestHandler,

  export: (async (req, res) => {
    const file = await service.export(
      requireUser(req),
      params(req).trackId,
      req.query as unknown as SubtitleExportQuery,
      auditContext(req),
    );
    res
      .status(200)
      .type(file.contentType)
      .attachment(file.fileName)
      .set('Cache-Control', 'no-store')
      .send(file.body);
  }) satisfies RequestHandler,
};
