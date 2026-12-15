import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate.js';
import { noStore } from '../../middleware/cache-control.js';
import { requirePermission } from '../../middleware/require-permission.js';
import { validate } from '../../middleware/validate.js';
import { filesController } from './files.controller.js';
import {
  fileIdParams,
  listProjectFilesQuery,
  projectIdParams,
  renameFileBody,
} from './files.schema.js';

/**
 * API_Endpoints.md "Files and uploads": file list, details, rename, delete and signed
 * download/stream URLs (Phase 1). Who may see a file is decided by file-access.service.ts;
 * files the caller may not see are 404.
 */
export const filesRouter = Router();

const signedIn = [authenticate, noStore];

// TODO(phase-2): POST /projects/:projectId/files/link (import from YouTube, Drive, Dropbox).
filesRouter.get(
  '/projects/:projectId/files',
  ...signedIn,
  requirePermission('files:download'),
  validate({ params: projectIdParams, query: listProjectFilesQuery }),
  filesController.listProjectFiles,
);
filesRouter.get(
  '/files/:fileId',
  ...signedIn,
  validate({ params: fileIdParams }),
  filesController.get,
);
filesRouter.patch(
  '/files/:fileId',
  ...signedIn,
  validate({ params: fileIdParams, body: renameFileBody }),
  filesController.rename,
);
filesRouter.delete(
  '/files/:fileId',
  ...signedIn,
  validate({ params: fileIdParams }),
  filesController.remove,
);
filesRouter.get(
  '/files/:fileId/download',
  ...signedIn,
  validate({ params: fileIdParams }),
  filesController.download,
);
filesRouter.get(
  '/files/:fileId/stream',
  ...signedIn,
  validate({ params: fileIdParams }),
  filesController.stream,
);
filesRouter.get(
  '/files/:fileId/waveform',
  ...signedIn,
  validate({ params: fileIdParams }),
  filesController.waveform,
);
