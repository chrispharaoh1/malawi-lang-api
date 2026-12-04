import type { Request, RequestHandler } from 'express';
import { requireUser } from '../../common/request.js';
import { uploadsService } from './uploads.service.js';
import type { CompleteUploadBody, PartUrlsBody, StartUploadBody } from './uploads.schema.js';

const uploadId = (req: Request) => (req.params as { uploadId: string }).uploadId;

export const uploadsController = {
  start: (async (req, res) => {
    const result = await uploadsService.start(
      requireUser(req),
      req.permissionScope!,
      req.body as StartUploadBody,
    );
    res.status(201).json(result);
  }) satisfies RequestHandler,

  status: (async (req, res) => {
    res.json(await uploadsService.status(requireUser(req), uploadId(req)));
  }) satisfies RequestHandler,

  parts: (async (req, res) => {
    res.json(
      await uploadsService.partUrls(requireUser(req), uploadId(req), req.body as PartUrlsBody),
    );
  }) satisfies RequestHandler,

  complete: (async (req, res) => {
    res.json(
      await uploadsService.complete(
        requireUser(req),
        uploadId(req),
        req.body as CompleteUploadBody,
      ),
    );
  }) satisfies RequestHandler,

  abort: (async (req, res) => {
    await uploadsService.abort(requireUser(req), uploadId(req));
    res.status(204).end();
  }) satisfies RequestHandler,
};
