import type { Request, RequestHandler } from 'express';
import { requireUser } from '../../common/request.js';
import { auditContext } from '../../middleware/audit.js';
import { filesService } from './files.service.js';
import type { ListProjectFilesQuery, RenameFileBody } from './files.schema.js';

const fileId = (req: Request) => (req.params as { fileId: string }).fileId;

export const filesController = {
  listProjectFiles: (async (req, res) => {
    res.json(
      await filesService.listProjectFiles(
        requireUser(req),
        req.permissionScope!,
        (req.params as { projectId: string }).projectId,
        req.query as unknown as ListProjectFilesQuery,
        req.originalUrl,
      ),
    );
  }) satisfies RequestHandler,

  get: (async (req, res) => {
    res.json(await filesService.getFile(requireUser(req), fileId(req)));
  }) satisfies RequestHandler,

  rename: (async (req, res) => {
    res.json(await filesService.rename(requireUser(req), fileId(req), req.body as RenameFileBody));
  }) satisfies RequestHandler,

  remove: (async (req, res) => {
    await filesService.remove(requireUser(req), fileId(req));
    res.status(204).end();
  }) satisfies RequestHandler,

  download: (async (req, res) => {
    res.json(
      await filesService.signedUrl(requireUser(req), fileId(req), 'download', auditContext(req)),
    );
  }) satisfies RequestHandler,

  stream: (async (req, res) => {
    res.json(
      await filesService.signedUrl(requireUser(req), fileId(req), 'stream', auditContext(req)),
    );
  }) satisfies RequestHandler,

  waveform: (async (req, res) => {
    res.json(await filesService.waveform(requireUser(req), fileId(req)));
  }) satisfies RequestHandler,
};
