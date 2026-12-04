import type { Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma.js';

/** Projects that still accept new files. */
export const CLOSED_PROJECT_STATUSES = ['completed', 'cancelled', 'refunded'];

export const uploadFileSelect = {
  id: true,
  project_id: true,
  uploaded_by: true,
  kind: true,
  original_name: true,
  storage_key: true,
  mime_type: true,
  size_bytes: true,
  duration_seconds: true,
  upload_status: true,
  scan_status: true,
  quality_flags: true,
  created_at: true,
  updated_at: true,
  deleted_at: true,
} satisfies Prisma.filesSelect;

export type UploadFileRow = Prisma.filesGetPayload<{ select: typeof uploadFileSelect }>;

export const uploadsRepository = {
  /** Multipart uploads still "uploading" that were started before `before`. */
  findStaleUploads(before: Date) {
    return prisma.files.findMany({
      where: { upload_status: 'uploading', created_at: { lt: before }, deleted_at: null },
      select: uploadFileSelect,
      take: 500,
    });
  },

  /** uploading -> failed (only if still uploading). */
  async markUploadFailed(fileId: string): Promise<boolean> {
    const result = await prisma.files.updateMany({
      where: { id: fileId, upload_status: 'uploading' },
      data: { upload_status: 'failed', updated_at: new Date() },
    });
    return result.count === 1;
  },

  /** An open project the user may upload to; `scope` is the scopeWhere fragment. */
  findUploadableProject(projectId: string, scope: Prisma.projectsWhereInput) {
    return prisma.projects.findFirst({
      where: {
        AND: [
          { id: projectId, deleted_at: null, status: { notIn: CLOSED_PROJECT_STATUSES } },
          scope,
        ],
      },
      select: { id: true },
    });
  },

  createFile(data: {
    id: string;
    projectId: string | null;
    uploadedBy: string | null;
    kind: string;
    originalName: string;
    storageKey: string;
    mimeType: string;
    sizeBytes: number;
    checksum: string;
    uploadStatus: 'uploading' | 'complete';
    qualityFlags: Prisma.InputJsonObject;
  }): Promise<UploadFileRow> {
    return prisma.files.create({
      data: {
        id: data.id,
        project_id: data.projectId,
        uploaded_by: data.uploadedBy,
        kind: data.kind,
        original_name: data.originalName,
        storage_key: data.storageKey,
        mime_type: data.mimeType,
        size_bytes: BigInt(data.sizeBytes),
        checksum_sha256: data.checksum,
        upload_status: data.uploadStatus,
        scan_status: 'pending',
        quality_flags: data.qualityFlags,
      },
      select: uploadFileSelect,
    });
  },

  /** The user's own upload (any status), or null. */
  findOwnUpload(fileId: string, userId: string): Promise<UploadFileRow | null> {
    return prisma.files.findFirst({
      where: { id: fileId, uploaded_by: userId, deleted_at: null },
      select: uploadFileSelect,
    });
  },

  /**
   * Moves an upload out of "uploading" (to complete or failed) with new quality_flags.
   * Returns false if it was no longer uploading (completed or aborted meanwhile).
   */
  async finishUpload(
    fileId: string,
    status: 'complete' | 'failed',
    qualityFlags: Prisma.InputJsonObject,
  ): Promise<boolean> {
    const result = await prisma.files.updateMany({
      where: { id: fileId, upload_status: 'uploading' },
      data: { upload_status: status, quality_flags: qualityFlags },
    });
    return result.count === 1;
  },

  findFile(fileId: string): Promise<UploadFileRow | null> {
    return prisma.files.findUnique({ where: { id: fileId }, select: uploadFileSelect });
  },
};
