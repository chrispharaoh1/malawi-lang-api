import type { Request, RequestHandler } from 'express';
import { requireUser } from '../../common/request.js';
import { auditContext } from '../../middleware/audit.js';
import type {
  BulkSaveBody,
  CreateSpeakerBody,
  ExportQuery,
  InsertSegmentBody,
  PatchSegmentBody,
  PatchSpeakerBody,
} from './transcripts.schema.js';
import { transcriptsService as service } from './transcripts.service.js';

const params = (req: Request) =>
  req.params as { taskId: string; transcriptId: string; segmentId: string; speakerId: string };

export const transcriptsController = {
  open: (async (req, res) => {
    res.json(await service.openForTask(requireUser(req), params(req).taskId, auditContext(req)));
  }) satisfies RequestHandler,

  bulkSave: (async (req, res) => {
    res.json(
      await service.bulkSave(requireUser(req), params(req).transcriptId, req.body as BulkSaveBody),
    );
  }) satisfies RequestHandler,

  insertSegment: (async (req, res) => {
    res
      .status(201)
      .json(
        await service.insertSegment(
          requireUser(req),
          params(req).transcriptId,
          req.body as InsertSegmentBody,
        ),
      );
  }) satisfies RequestHandler,

  updateSegment: (async (req, res) => {
    const { transcriptId, segmentId } = params(req);
    res.json(
      await service.updateSegment(
        requireUser(req),
        transcriptId,
        segmentId,
        req.body as PatchSegmentBody,
      ),
    );
  }) satisfies RequestHandler,

  deleteSegment: (async (req, res) => {
    const { transcriptId, segmentId } = params(req);
    res.json(await service.deleteSegment(requireUser(req), transcriptId, segmentId));
  }) satisfies RequestHandler,

  listSpeakers: (async (req, res) => {
    res.json(await service.listSpeakers(requireUser(req), params(req).transcriptId));
  }) satisfies RequestHandler,

  createSpeaker: (async (req, res) => {
    res
      .status(201)
      .json(
        await service.createSpeaker(
          requireUser(req),
          params(req).transcriptId,
          req.body as CreateSpeakerBody,
        ),
      );
  }) satisfies RequestHandler,

  updateSpeaker: (async (req, res) => {
    const { transcriptId, speakerId } = params(req);
    res.json(
      await service.updateSpeaker(
        requireUser(req),
        transcriptId,
        speakerId,
        req.body as PatchSpeakerBody,
      ),
    );
  }) satisfies RequestHandler,

  waveform: (async (req, res) => {
    res.set('Cache-Control', 'private, max-age=3600');
    res.json(await service.waveform(requireUser(req), params(req).transcriptId));
  }) satisfies RequestHandler,

  export: (async (req, res) => {
    const file = await service.export(
      requireUser(req),
      params(req).transcriptId,
      req.query as unknown as ExportQuery,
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
