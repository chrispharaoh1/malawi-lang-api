import { AppError, NotFoundError } from '../../../common/errors.js';
import type { AuthUser } from '../../../common/types.js';
import { auditService, type AuditContext } from '../../../services/audit.service.js';
import { canAccessFile } from '../../../services/file-access.service.js';
import { requestRescan } from '../../../services/file-scan.service.js';
import { scanDetails, toFileResponse } from '../../files/files.mapper.js';
import { filesRepository } from '../../files/files.repository.js';

export const adminFilesService = {
  /**
   * POST /admin/files/{id}/rescan: sets the file back to scan_status "pending" and queues a new
   * virus scan (scan-file job); answers 202 with the file. Any status may be rescanned (a
   * failed scan once the scanner is back, or an infected file after a false positive).
   * 404 for files the staff member may not download; 409 FILE_NOT_READY while the upload is
   * unfinished or the file is deleted. Audited (file.rescan, before and after).
   */
  async rescan(user: AuthUser, fileId: string, context: AuditContext) {
    const file = await filesRepository.findFile(fileId);
    if (
      !file ||
      !(await canAccessFile(
        user,
        {
          id: file.id,
          kind: file.kind,
          uploaded_by: file.uploaded_by,
          deleted_at: file.deleted_at,
          project_id: file.project_id,
          project: file.projects,
        },
        'download',
      ))
    ) {
      throw new NotFoundError('File not found');
    }
    if (file.deleted_at || file.upload_status !== 'complete') {
      throw new AppError(409, 'FILE_NOT_READY', 'Only a stored, complete file can be scanned', {
        upload_status: file.upload_status,
        deleted: Boolean(file.deleted_at),
      });
    }
    const before = { scan_status: file.scan_status, ...scanDetails(file) };
    const flag = await requestRescan(file.id, user.id);
    await auditService.log({
      action: 'file.rescan',
      entityType: 'file',
      entityId: file.id,
      before,
      after: { scan_status: 'pending', requested_at: flag.requested_at },
      context,
    });
    const updated = await filesRepository.findFile(file.id);
    return toFileResponse(updated!);
  },
};
