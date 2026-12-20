import { scanFile } from '../../services/file-scan.service.js';

/**
 * scan-file: virus scan of an uploaded file (files.scan_mode, ClamAV), queued right after the
 * upload completes and by POST /admin/files/{id}/rescan. See src/services/file-scan.service.ts.
 */
export function scanFileJob(data: { fileId: string }, attempt: { final: boolean }) {
  return scanFile(data.fileId, attempt);
}
