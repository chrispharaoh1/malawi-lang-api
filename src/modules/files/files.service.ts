import { AppError, NotFoundError, ValidationError } from '../../common/errors.js';
import { buildPage, orderByArgs, pageArgs } from '../../common/pagination.js';
import type { AuthUser } from '../../common/types.js';
import { env } from '../../config/env.js';
import type { Scope } from '../../config/permissions.js';
import { extensionOf } from '../../config/file-types.js';
import { displayFileName, storage } from '../../lib/storage.js';
import { auditService, type AuditContext } from '../../services/audit.service.js';
import { canAccessFile, type FileAction } from '../../services/file-access.service.js';
import { scopeWhere } from '../../services/permission.service.js';
import { toFileResponse } from './files.mapper.js';
import { filesRepository, type FileRow } from './files.repository.js';
import type {
  FileResponse,
  ListProjectFilesQuery,
  RenameFileBody,
  SignedUrlResponse,
} from './files.schema.js';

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
   * Every call writes one audit_logs row (file.download).
   */
  async signedUrl(
    user: AuthUser,
    fileId: string,
    mode: 'download' | 'stream',
    context: AuditContext,
  ): Promise<SignedUrlResponse> {
    const file = await loadFile(user, fileId, 'download');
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
      after: { mode, file_name: file.original_name, project_id: file.project_id },
      context,
    });

    return {
      url,
      expires_in: expiresIn,
      expires_at: new Date(Date.now() + expiresIn * 1000).toISOString(),
      file_name: file.original_name,
    };
  },
};
