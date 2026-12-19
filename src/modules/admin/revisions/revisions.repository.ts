import type { Prisma } from '@prisma/client';
import { prisma } from '../../../lib/prisma.js';

type Tx = Prisma.TransactionClient;

export const staffRevisionSelect = {
  id: true,
  deliverable_id: true,
  reason_type: true,
  is_billable: true,
  status: true,
  summary: true,
  resolved_at: true,
  created_at: true,
  updated_at: true,
  users_revision_requests_requested_byTousers: {
    select: { id: true, full_name: true, email: true },
  },
  users_revision_requests_resolved_byTousers: { select: { id: true, full_name: true } },
  _count: { select: { revision_comments: true } },
  deliverables: {
    select: {
      id: true,
      version: true,
      format: true,
      status: true,
      delivered_at: true,
      auto_complete_at: true,
      files: { select: { id: true, original_name: true, mime_type: true, size_bytes: true } },
      service_requests: {
        select: {
          id: true,
          reference: true,
          status: true,
          project_id: true,
          projects: { select: { id: true, reference: true, title: true, status: true } },
        },
      },
    },
  },
} satisfies Prisma.revision_requestsSelect;
export type StaffRevisionRow = Prisma.revision_requestsGetPayload<{
  select: typeof staffRevisionSelect;
}>;

const commentSelect = {
  id: true,
  anchor_type: true,
  anchor_ms: true,
  anchor_ref: true,
  comment: true,
  is_resolved: true,
  created_at: true,
  updated_at: true,
  users: { select: { id: true, full_name: true, user_type: true } },
} satisfies Prisma.revision_commentsSelect;
export type StaffCommentRow = Prisma.revision_commentsGetPayload<{
  select: typeof commentSelect;
}>;

const taskSelect = {
  id: true,
  reference: true,
  task_type: true,
  status: true,
  users: { select: { id: true, full_name: true } },
} satisfies Prisma.tasksSelect;

/** Revisions of a request that are still waiting for work (open or accepted). */
const OPEN = ['open', 'in_progress'];

export const adminRevisionsRepository = {
  transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    return prisma.$transaction(fn, { timeout: 30_000 });
  },

  findRequest(requestId: string, scope: Prisma.service_requestsWhereInput) {
    return prisma.service_requests.findFirst({
      where: { AND: [{ id: requestId }, { projects: { deleted_at: null } }, scope] },
      select: { id: true },
    });
  },

  find(revisionId: string, requestScope: Prisma.service_requestsWhereInput) {
    return prisma.revision_requests.findFirst({
      where: {
        id: revisionId,
        deliverables: {
          service_requests: { AND: [{ projects: { deleted_at: null } }, requestScope] },
        },
      },
      select: staffRevisionSelect,
    });
  },

  /** Every revision of the request, oldest first (round 1 first). */
  listForRequest(requestId: string) {
    return prisma.revision_requests.findMany({
      where: { deliverables: { service_request_id: requestId } },
      orderBy: [{ created_at: 'asc' }, { id: 'asc' }],
      select: staffRevisionSelect,
    });
  },

  /** Ids of the request's revisions, oldest first (the round is the position + 1). */
  async roundIds(requestId: string): Promise<string[]> {
    const rows = await prisma.revision_requests.findMany({
      where: { deliverables: { service_request_id: requestId } },
      orderBy: [{ created_at: 'asc' }, { id: 'asc' }],
      select: { id: true },
    });
    return rows.map((r) => r.id);
  },

  comments(revisionId: string) {
    return prisma.revision_comments.findMany({
      where: { revision_request_id: revisionId },
      orderBy: [{ created_at: 'asc' }, { id: 'asc' }],
      select: commentSelect,
    });
  },

  /** Open or accepted revisions per deliverable. */
  async openCounts(deliverableIds: readonly string[]): Promise<Map<string, number>> {
    const rows = await prisma.revision_requests.groupBy({
      by: ['deliverable_id'],
      where: { deliverable_id: { in: [...deliverableIds] }, status: { in: OPEN } },
      _count: { _all: true },
    });
    return new Map(rows.map((r) => [r.deliverable_id, r._count._all]));
  },

  /** The audit entries written when the revisions were created (what they reopened). */
  creationEntries(revisionIds: readonly string[]) {
    return prisma.audit_logs.findMany({
      where: {
        action: 'revision.create',
        entity_type: 'revision_request',
        entity_id: { in: [...revisionIds] },
      },
      select: { entity_id: true, after_data: true },
    });
  },

  /** Staff decisions (accept, decline), newest first, with who made them. */
  decisionEntries(revisionIds: readonly string[]) {
    return prisma.audit_logs.findMany({
      where: {
        action: { in: ['revision.accept', 'revision.decline'] },
        entity_type: 'revision_request',
        entity_id: { in: [...revisionIds] },
      },
      orderBy: { occurred_at: 'desc' },
      select: {
        entity_id: true,
        action: true,
        after_data: true,
        occurred_at: true,
        users: { select: { id: true, full_name: true } },
      },
    });
  },

  tasks(ids: readonly string[]) {
    return prisma.tasks.findMany({ where: { id: { in: [...ids] } }, select: taskSelect });
  },

  /** Tasks of these types on the request (for revisions created before their ids were kept). */
  tasksOfTypes(requestId: string, types: readonly string[]) {
    return prisma.tasks.findMany({
      where: { service_request_id: requestId, task_type: { in: [...types] } },
      orderBy: { sequence: 'asc' },
      select: taskSelect,
    });
  },

  /* Decision (inside the transaction) --------------------------------------- */

  async lockRevision(tx: Tx, revisionId: string) {
    const rows = await tx.$queryRaw<{ status: string }[]>`
      SELECT status FROM revision_requests WHERE id = ${revisionId}::uuid FOR UPDATE`;
    return rows[0]?.status ?? null;
  },

  async lockRequest(tx: Tx, requestId: string): Promise<string> {
    const rows = await tx.$queryRaw<{ status: string }[]>`
      SELECT status FROM service_requests WHERE id = ${requestId}::uuid FOR UPDATE`;
    return rows[0].status;
  },

  async updateRevision(
    tx: Tx,
    revisionId: string,
    data: {
      status: string;
      isBillable?: boolean;
      resolvedBy?: string;
      now: Date;
    },
  ) {
    const update: Prisma.revision_requestsUncheckedUpdateInput = {
      status: data.status,
      updated_at: data.now,
    };
    if (data.isBillable !== undefined) update.is_billable = data.isBillable;
    if (data.resolvedBy) {
      update.resolved_by = data.resolvedBy;
      update.resolved_at = data.now;
    }
    await tx.revision_requests.update({ where: { id: revisionId }, data: update });
  },

  /** Other open or accepted revisions of the same request. */
  otherOpen(tx: Tx, requestId: string, exceptId: string) {
    return tx.revision_requests.count({
      where: {
        id: { not: exceptId },
        status: { in: OPEN },
        deliverables: { service_request_id: requestId },
      },
    });
  },

  taskStatuses(tx: Tx, ids: readonly string[]) {
    return tx.tasks.findMany({
      where: { id: { in: [...ids] } },
      select: { id: true, task_type: true, status: true },
    });
  },

  /** A reopened task back to approved (only from the status it is in). */
  async approveTask(tx: Tx, taskId: string, from: string, now: Date): Promise<boolean> {
    const result = await tx.tasks.updateMany({
      where: { id: taskId, status: from },
      data: { status: 'approved', approved_at: now, updated_at: now },
    });
    return result.count === 1;
  },

  requestStatuses(tx: Tx, projectId: string) {
    return tx.service_requests.findMany({
      where: { project_id: projectId },
      select: { status: true },
    });
  },

  async projectStatus(tx: Tx, projectId: string): Promise<string> {
    const row = await tx.projects.findUniqueOrThrow({
      where: { id: projectId },
      select: { status: true },
    });
    return row.status;
  },

  /** The client gets a new review window on the delivered version. */
  async restartReviewWindow(tx: Tx, deliverableId: string, autoCompleteAt: Date, now: Date) {
    await tx.deliverables.updateMany({
      where: { id: deliverableId, status: 'delivered' },
      data: { auto_complete_at: autoCompleteAt, updated_at: now },
    });
  },
};
