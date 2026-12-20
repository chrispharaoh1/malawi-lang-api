import type { RequestHandler } from 'express';
import { requireUser } from '../../../common/request.js';
import { auditContext } from '../../../middleware/audit.js';
import { adminFilesService } from './files.service.js';

export const adminFilesController = {
  rescan: (async (req, res) => {
    res
      .status(202)
      .json(
        await adminFilesService.rescan(
          requireUser(req),
          (req.params as { fileId: string }).fileId,
          auditContext(req),
        ),
      );
  }) satisfies RequestHandler,
};
