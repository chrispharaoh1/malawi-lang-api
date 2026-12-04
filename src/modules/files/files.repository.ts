import type { Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma.js';
import { CLIENT_DELIVERABLE_STATUSES } from '../../services/file-access.repository.js';

const fileSelect = {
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
  projects: { select: { client_user_id: true, organisation_id: true, status: true } },
} satisfies Prisma.filesSelect;

export type FileRow = Prisma.filesGetPayload<{ select: typeof fileSelect }>;

export const filesRepository = {
  findFile(fileId: string): Promise<FileRow | null> {
    return prisma.files.findUnique({ where: { id: fileId }, select: fileSelect });
  },

  /** A project visible to the caller; `scope` is the scopeWhere fragment. */
  findVisibleProject(projectId: string, scope: Prisma.projectsWhereInput) {
    return prisma.projects.findFirst({
      where: { AND: [{ id: projectId, deleted_at: null }, scope] },
      select: { id: true },
    });
  },

  async listProjectFiles(input: {
    projectId: string;
    kind?: string;
    /** Hide deliverable files without a client-visible deliverable (draft, pending_review). */
    onlyReleasedDeliverables?: boolean;
    q?: string;
    orderBy: Prisma.filesOrderByWithRelationInput[];
    skip: number;
    take: number;
  }) {
    const where: Prisma.filesWhereInput = {
      project_id: input.projectId,
      deleted_at: null,
      ...(input.kind && { kind: input.kind }),
      ...(input.q && { original_name: { contains: input.q, mode: 'insensitive' } }),
      ...(input.onlyReleasedDeliverables && {
        NOT: {
          kind: 'deliverable',
          deliverables: { none: { status: { in: [...CLIENT_DELIVERABLE_STATUSES] } } },
        },
      }),
    };
    const [rows, count] = await Promise.all([
      prisma.files.findMany({
        where,
        select: fileSelect,
        orderBy: input.orderBy,
        skip: input.skip,
        take: input.take,
      }),
      prisma.files.count({ where }),
    ]);
    return { rows, count };
  },

  rename(fileId: string, name: string): Promise<FileRow> {
    return prisma.files.update({
      where: { id: fileId },
      data: { original_name: name },
      select: fileSelect,
    });
  },

  /** Soft delete; false if it was already deleted. */
  async softDelete(fileId: string): Promise<boolean> {
    const result = await prisma.files.updateMany({
      where: { id: fileId, deleted_at: null },
      data: { deleted_at: new Date() },
    });
    return result.count === 1;
  },
};
