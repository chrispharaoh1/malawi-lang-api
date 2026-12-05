import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate.js';
import { noStore } from '../../middleware/cache-control.js';
import { uploadLimiter } from '../../middleware/rate-limit.js';
import { requirePermission } from '../../middleware/require-permission.js';
import { validate } from '../../middleware/validate.js';
import { uploadsController } from './uploads.controller.js';
import {
  completeUploadBody,
  partUrlsBody,
  startUploadBody,
  uploadIdParams,
} from './uploads.schema.js';

/**
 * API_Endpoints.md "Files and uploads": resumable multipart uploads (Phase 1).
 * Only the uploader can see or continue an upload.
 * For now only clients upload (requests:create, own/org scope on the project); staff and
 * linguist uploads come with the admin and workspace steps.
 */
export const uploadsRouter = Router();

uploadsRouter.use(authenticate, noStore);

uploadsRouter.post(
  '/',
  requirePermission('requests:create'),
  uploadLimiter,
  validate({ body: startUploadBody }),
  uploadsController.start,
);
uploadsRouter.get('/:uploadId', validate({ params: uploadIdParams }), uploadsController.status);
uploadsRouter.post(
  '/:uploadId/parts',
  uploadLimiter,
  validate({ params: uploadIdParams, body: partUrlsBody }),
  uploadsController.parts,
);
uploadsRouter.post(
  '/:uploadId/complete',
  uploadLimiter,
  validate({ params: uploadIdParams, body: completeUploadBody }),
  uploadsController.complete,
);
uploadsRouter.delete('/:uploadId', validate({ params: uploadIdParams }), uploadsController.abort);
