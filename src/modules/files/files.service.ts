import { AppError, NotFoundError, ValidationError } from '../../common/errors.js';
import { buildPage, orderByArgs, pageArgs } from '../../common/pagination.js';
import type { AuthUser } from '../../common/types.js';
import { env } from '../../config/env.js';
import type { Scope } from '../../config/permissions.js';
import { extensionOf } from '../../config/file-types.js';
import {
  WAVEFORM_DECODE_RATE,
  WAVEFORM_PAIRS_PER_SECOND,
  waveformKey,
} from '../../lib/media-waveform.js';
import { displayFileName, storage } from '../../lib/storage.js';
import { auditService, type AuditContext } from '../../services/audit.service.js';
import { canAccessFile, type FileAction } from '../../services/file-access.service.js';
import { scopeWhere } from '../../services/permission.service.js';
import { settingsService } from '../../services/settings.service.js';
import { scanDetails, toFileResponse } from './files.mapper.js';
import { filesRepository, type FileRow } from './files.repository.js';
import type {
  FileResponse,
  ListProjectFilesQuery,
  RenameFileBody,
  SignedUrlResponse,
  WaveformResponse,
} from './files.schema.js';

const MEDIA_TYPE = /^(audio|video)\//;

/** quality_flags.waveform written by the analyse-media job (services/file-processing). */
function waveformFlag(
  flags: unknown,
): { status?: unknown; reason?: unknown; [k: string]: unknown } | null {
  if (!flags || typeof flags !== 'object' || Array.isArray(flags)) return null;
  const value = (flags as Record<string, unknown>).waveform;
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** The file if the user may do `action` with it; otherwise 404 (never reveal hidden files). */
async function loadFile(user: AuthUser, fileId: string, action: FileAction): Promise<FileRow> {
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
      action,
    ))
  ) {
    throw new NotFoundError('File not found');
  }
  return file;
}

export const filesService = {
  async listProjectFiles(
    user: AuthUser,
    scope: Scope,
    projectId: string,
    query: ListProjectFilesQuery,
    url: string,
  ) {
    const project = await filesRepository.findVisibleProject(
      projectId,
      scopeWhere(user, scope, { ownerField: 'client_user_id', orgField: 'organisation_id' }),
    );
    if (!project) throw new NotFoundError('Project not found');
    const { rows, count } = await filesRepository.listProjectFiles({
      projectId,
      kind: query.kind,
      // Clients never see deliverable files that are not released to them yet.
      onlyReleasedDeliverables: user.userType === 'client',
      q: query.q,
      orderBy: orderByArgs(query.sort),
      ...pageArgs(query),
    });
    return buildPage(rows.map(toFileResponse), count, query, url);
  },

  async getFile(user: AuthUser, fileId: string): Promise<FileResponse> {
    return toFileResponse(await loadFile(user, fileId, 'view'));
  },

  /** Changes only the display name; the extension must stay the same. */
  async rename(user: AuthUser, fileId: string, body: RenameFileBody): Promise<FileResponse> {
    const file = await loadFile(user, fileId, 'edit');
    const name = displayFileName(body.original_name);
    if (!name || extensionOf(name) !== extensionOf(file.original_name)) {
      throw new ValidationError('The request is not valid', {
        issues: [
          {
            path: 'original_name',
            code: 'invalid_value',
            message: `Keep the file extension ".${extensionOf(file.original_name)}"`,
          },
        ],
      });
    }
    return toFileResponse(await filesRepository.rename(file.id, name));
  },

  /** Soft delete, only for files in a draft project. */
  async remove(user: AuthUser, fileId: string): Promise<void> {
    const file = await loadFile(user, fileId, 'delete');
    if (file.projects?.status !== 'draft') {
      throw new AppError(
        409,
        'FILE_LOCKED',
        'Files can only be removed while the project is a draft',
        {
          project_status: file.projects?.status ?? null,
        },
      );
    }
    await filesRepository.softDelete(file.id);
    // TODO: storage cleanup job removes the object after the retention period (files.delete_after).
  },

  /**
   * Short-lived signed URL. "download" saves the file; "stream" plays it in the browser.
   * Every call writes one audit_logs row (file.download, with the scan status). Infected
   * files: 409 FILE_INFECTED for everyone. Not yet clean (pending, failed): staff only
   * (files.staff_access_while_scanning), else 409 FILE_NOT_SCANNED.
   */
  async signedUrl(
    user: AuthUser,
    fileId: string,
    mode: 'download' | 'stream',
    context: AuditContext,
  ): Promise<SignedUrlResponse> {
    const file = await loadFile(user, fileId, mode);
    if (file.scan_status === 'infected') {
      throw new AppError(
        409,
        'FILE_INFECTED',
        'This file failed the virus check and cannot be downloaded',
      );
    }
    if (file.upload_status !== 'complete') {
      throw new AppError(409, 'FILE_NOT_READY', 'This file has not finished uploading', {
        upload_status: file.upload_status,
      });
    }
    // Not clean yet (scan pending or failed): staff may open it (setting
    // files.staff_access_while_scanning, default true; audited with the scan status); clients
    // and linguists only ever get clean files.
    if (file.scan_status !== 'clean') {
      const staff = user.userType === 'staff';
      if (!staff || !(await settingsService.staffAccessWhileScanning())) {
        const { scan_error } = scanDetails(file);
        throw new AppError(
          409,
          'FILE_NOT_SCANNED',
          file.scan_status === 'failed'
            ? 'This file could not be checked for viruses yet, so it cannot be opened'
            : 'This file is still being checked for viruses; try again in a moment',
          {
            scan_status: file.scan_status,
            scan_error,
            ...(staff && { setting: 'files.staff_access_while_scanning' }),
          },
        );
      }
    }

    // TODO: "stream" should point at a compressed preview once previews are generated
    // (file-processing jobs); until then it streams the original inline.
    const expiresIn = env.SIGNED_URL_TTL_SECONDS;
    const url = await storage().signDownloadUrl(file.storage_key, {
      expiresIn,
      filename: file.original_name,
      disposition: mode === 'download' ? 'attachment' : 'inline',
      contentType: file.mime_type,
    });

    await auditService.log({
      action: 'file.download',
      entityType: 'file',
      entityId: file.id,
      before: null,
      after: {
        mode,
        file_name: file.original_name,
        project_id: file.project_id,
        scan_status: file.scan_status,
      },
      context,
    });

    return {
      url,
      expires_in: expiresIn,
      expires_at: new Date(Date.now() + expiresIn * 1000).toISOString(),
      file_name: file.original_name,
      scan_status: file.scan_status,
    };
  },

  /**
   * GET /files/{id}/waveform: the waveform peaks of an audio or video file, with the access
   * rules of its download. Never an error for a visible file: status "ready" with a
   * short-lived signed URL of the peaks JSON (format in src/lib/media-waveform.ts), "pending"
   * while the upload or the analyse-media job has not finished, or "unavailable" with a
   * reason (not_media, file_infected, ffmpeg_missing, no_audio, decode_failed, missing).
   * Not written to the audit log: the peaks are derived data, not the file.
   */
  async waveform(user: AuthUser, fileId: string): Promise<WaveformResponse> {
    const file = await loadFile(user, fileId, 'stream');
    const answer = (
      status: WaveformResponse['status'],
      reason: string | null,
    ): WaveformResponse => ({ file_id: file.id, status, reason, waveform: null });
    if (!MEDIA_TYPE.test(file.mime_type)) return answer('unavailable', 'not_media');
    if (file.scan_status === 'infected') return answer('unavailable', 'file_infected');
    if (file.upload_status !== 'complete') return answer('pending', 'upload_incomplete');
    const flag = waveformFlag(file.quality_flags);
    if (!flag) return answer('pending', 'processing');
    if (flag.status !== 'ready') {
      return answer('unavailable', typeof flag.reason === 'string' ? flag.reason : 'unknown');
    }
    const key = waveformKey(file.id);
    if (!(await storage().headObject(key))) return answer('unavailable', 'missing');
    const expiresIn = env.SIGNED_URL_TTL_SECONDS;
    const url = await storage().signDownloadUrl(key, {
      expiresIn,
      disposition: 'inline',
      contentType: 'application/json',
      filename: 'waveform.json',
    });
    return {
      file_id: file.id,
      status: 'ready',
      reason: null,
      waveform: {
        format: 'audiowaveform-json-v2',
        channels: 1,
        bits: 8,
        sample_rate: WAVEFORM_DECODE_RATE,
        samples_per_pixel: WAVEFORM_DECODE_RATE / WAVEFORM_PAIRS_PER_SECOND,
        samples_per_second: Number(flag.samples_per_second) || WAVEFORM_PAIRS_PER_SECOND,
        length: Number(flag.length) || 0,
        duration_ms: Number(flag.duration_ms) || 0,
        url,
        expires_in: expiresIn,
        expires_at: new Date(Date.now() + expiresIn * 1000).toISOString(),
      },
    };
  },
};
