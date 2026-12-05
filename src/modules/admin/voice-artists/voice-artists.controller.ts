import type { Request, RequestHandler } from 'express';
import { requireUser } from '../../../common/request.js';
import { auditContext } from '../../../middleware/audit.js';
import type { ReceivedFile } from '../../../services/small-file.service.js';
import type {
  CreateArtistBody,
  ListArtistsQuery,
  PatchArtistBody,
  PublishArtistBody,
  SampleFields,
} from './voice-artists.schema.js';
import { adminVoiceArtistsService as service } from './voice-artists.service.js';

const params = (req: Request) => req.params as { id: string; sampleId: string };

export const adminVoiceArtistsController = {
  list: (async (req, res) => {
    res.json(await service.list(req.query as unknown as ListArtistsQuery, req.originalUrl));
  }) satisfies RequestHandler,
  create: (async (req, res) => {
    res.status(201).json(await service.create(req.body as CreateArtistBody, auditContext(req)));
  }) satisfies RequestHandler,
  update: (async (req, res) => {
    res.json(
      await service.update(
        requireUser(req),
        params(req).id,
        req.body as PatchArtistBody,
        auditContext(req),
      ),
    );
  }) satisfies RequestHandler,
  addSample: (async (req, res) => {
    res
      .status(201)
      .json(
        await service.addSample(
          params(req).id,
          req.file as ReceivedFile,
          req.body as SampleFields,
          auditContext(req),
          requireUser(req).id,
        ),
      );
  }) satisfies RequestHandler,
  removeSample: (async (req, res) => {
    res.json(await service.removeSample(params(req).id, params(req).sampleId, auditContext(req)));
  }) satisfies RequestHandler,
  publish: (async (req, res) => {
    res.json(
      await service.publish(params(req).id, req.body as PublishArtistBody, auditContext(req)),
    );
  }) satisfies RequestHandler,
};
