import type { AuthUser } from '../common/types.js';
import { staffProjectWhere, staffTaskWhere } from './admin-scope.js';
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

/** Staff who may see every file: files:download with scope "all". */
function isFileStaff(user: AuthUser): boolean {
  return effectiveScope(user, 'files:download') === 'all';
}

/**
 * Who may see or change a file:
 *  - view / download:
 *      the uploader;
 *      the client who owns the project, or (scope org) a member of the project's
 *        organisation; org without an organisation counts as own;
 *      a linguist assigned to a task on a service request that uses the file;
 *      staff with files:download scope all;
 *      staff with files:download scope own (or team): files of projects in their scope
 *        (assigned to them, see services/admin-scope.ts);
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
  if (file.deleted_at) return action !== 'edit' && action !== 'delete' && isFileStaff(user);

  const isUploader = file.uploaded_by !== null && file.uploaded_by === user.id;
  if (action === 'edit' || action === 'delete') return isUploader;

  if (isUploader || isFileStaff(user)) return true;

  if (
    file.project &&
    canAccess(user, 'files:download', file.project, {
      ownerField: 'client_user_id',
      orgField: 'organisation_id',
    })
  ) {
    // Only clients reach files through project ownership; staff need scope all (above).
    if (user.userType === 'client') {
      return file.kind === 'deliverable'
        ? fileAccessRepository.isReleasedDeliverableFile(file.id)
        : true;
    }
  }

  if (user.userType === 'linguist') {
    return fileAccessRepository.isAssignedLinguist(user.id, file.id);
  }
  if (user.userType === 'staff' && file.project_id) {
    const scope = effectiveScope(user, 'files:download');
    if (
      scope &&
      (await fileAccessRepository.isProjectInScope(file.project_id, staffProjectWhere(user, scope)))
    ) {
      return true;
    }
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
