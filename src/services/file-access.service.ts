import type { AuthUser } from '../common/types.js';
import { seesAllProjects, staffProjectWhere, staffTaskWhere } from './admin-scope.js';
import { fileAccessRepository } from './file-access.repository.js';
import { canAccess, effectiveScope } from './permission.service.js';

/**
 * What the caller wants to do with the file. "stream" is playing it in the browser
 * (GET /files/{id}/stream, and its waveform); every rule that allows download allows it too.
 */
export type FileAction = 'view' | 'download' | 'stream' | 'edit' | 'delete';

/** The fields of a file (and its project) the rules need. */
export interface FileForAccess {
  id: string;
  /** files.kind; deliverable files have an extra rule for clients (see below). */
  kind?: string;
  uploaded_by: string | null;
  deleted_at: Date | null;
  /** files.project_id; needed for staff whose files:download scope is not "all". */
  project_id?: string | null;
  project: { client_user_id: string; organisation_id: string | null } | null;
}

/** Staff who may see every file that is not in a project: files:download with scope "all". */
function isFileStaff(user: AuthUser): boolean {
  return user.userType === 'staff' && effectiveScope(user, 'files:download') === 'all';
}

/**
 * Staff and a project's file (Prompt B8): only for a project they reach, i.e. with
 * projects:view_all or assigned to it (services/admin-scope.ts), and files:download (any
 * scope) or being the uploader.
 */
async function staffReachesProjectFile(
  user: AuthUser,
  projectId: string,
  isUploader: boolean,
): Promise<boolean> {
  if (!isUploader && !effectiveScope(user, 'files:download')) return false;
  if (seesAllProjects(user)) return true;
  return fileAccessRepository.isProjectInScope(projectId, staffProjectWhere(user));
}

/**
 * Who may see or change a file:
 *  - view / download:
 *      the uploader;
 *      the client who owns the project, or (scope org) a member of the project's
 *        organisation; org without an organisation counts as own;
 *      a linguist assigned to a task on a service request that uses the file;
 *      staff, for a file of a project: files:download (any scope) or the uploader, and the
 *        project in reach (projects:view_all, or assigned to them: services/admin-scope.ts);
 *      staff, for a file outside any project: files:download scope all, or the uploader;
 *  - view / stream only (not download): reviewers, i.e. staff with quality:review or
 *    tasks:view, for the source media of a service request that has a submitted task within
 *    that permission's scope (so the work can be checked against it during review);
 *  - deliverable files (kind "deliverable") reach a client only through a deliverable the
 *    client may see (status delivered, approved or superseded): drafts and files waiting for
 *    review stay hidden;
 *  - edit / delete: the uploader only.
 *  - deleted files: staff only (view and download).
 * Callers answer 404 (not 403) when this is false, so hidden files cannot be discovered.
 */
export async function canAccessFile(
  user: AuthUser,
  file: FileForAccess,
  action: FileAction,
): Promise<boolean> {
  const isUploader = file.uploaded_by !== null && file.uploaded_by === user.id;
  const projectId = file.project_id ?? null;

  if (file.deleted_at) {
    if (action === 'edit' || action === 'delete' || user.userType !== 'staff') return false;
    if (!isFileStaff(user)) return false;
    return projectId ? staffReachesProjectFile(user, projectId, false) : true;
  }
  if (action === 'edit' || action === 'delete') return isUploader;

  if (user.userType === 'staff') {
    if (projectId) {
      if (await staffReachesProjectFile(user, projectId, isUploader)) return true;
    } else if (isUploader || isFileStaff(user)) {
      return true;
    }
  } else if (isUploader) {
    return true;
  }

  if (
    file.project &&
    canAccess(user, 'files:download', file.project, {
      ownerField: 'client_user_id',
      orgField: 'organisation_id',
    })
  ) {
    // Only clients reach files through project ownership; staff are handled above.
    if (user.userType === 'client') {
      return file.kind === 'deliverable'
        ? fileAccessRepository.isReleasedDeliverableFile(file.id)
        : true;
    }
  }

  if (user.userType === 'linguist') {
    return fileAccessRepository.isAssignedLinguist(user.id, file.id);
  }
  if (user.userType === 'staff' && (action === 'view' || action === 'stream')) {
    for (const permission of ['quality:review', 'tasks:view']) {
      const scope = effectiveScope(user, permission);
      if (
        scope &&
        (await fileAccessRepository.isMediaInReview(file.id, staffTaskWhere(user, scope)))
      ) {
        return true;
      }
    }
  }
  return false;
}
