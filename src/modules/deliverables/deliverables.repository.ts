import type { Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma.js';
import { CLIENT_DELIVERABLE_STATUSES } from '../../services/file-access.repository.js';

type Tx = Prisma.TransactionClient;

export { CLIENT_DELIVERABLE_STATUSES };

/** Revision requests that still count as open (limit of 3 per deliverable). */
export const OPEN_REVISION_STATUSES = ['open', 'in_progress'] as const;

/** Tasks that go back to the linguist when the client asks for a revision. */
export const REWORK_TASK_TYPES = ['transcribe', 'translate', 'subtitle_timing', 'record'] as const;

export const deliverableSelect = {
  id: true,
  service_request_id: true,
  file_id: true,
  version: true,
  format: true,
  status: true,
  delivered_at: true,
  client_approved_at: true,
  auto_complete_at: true,
  notes: true,
  created_at: true,
  files: {
    select: {
      id: true,
      kind: true,
      original_name: true,
      mime_type: true,
      size_bytes: true,
      storage_key: true,
      upload_status: true,
      scan_status: true,
      uploaded_by: true,
      deleted_at: true,
      // Read for delivery_message only; never returned as it is.
      quality_flags: true,
    },
  },
  service_requests: {
    select: {
      id: true,
      reference: true,
      status: true,
      project_id: true,
      projects: {
        select: {
          id: true,
          reference: true,
          status: true,
          client_user_id: true,
          organisation_id: true,
        },
      },
    },
  },
} satisfies Prisma.deliverablesSelect;
export type DeliverableRow = Prisma.deliverablesGetPayload<{ select: typeof deliverableSelect }>;

export const commentSelect = {
  id: true,
  revision_request_id: true,
  author_id: true,
  anchor_type: true,
  anchor_ms: true,
  anchor_ref: true,
  comment: true,
  is_resolved: true,
  created_at: true,
  updated_at: true,
  users: { select: { id: true, full_name: true, user_type: true } },
} satisfies Prisma.revision_commentsSelect;
export type CommentRow = Prisma.revision_commentsGetPayload<{ select: typeof commentSelect }>;

export const revisionSelect = {
  id: true,
  deliverable_id: true,
  requested_by: true,
  reason_type: true,
  is_billable: true,
  status: true,
  summary: true,
  resolved_at: true,
  created_at: true,
  updated_at: true,
  users_revision_requests_requested_byTousers: { select: { id: true, full_name: true } },
  _count: { select: { revision_comments: true } },
} satisfies Prisma.revision_requestsSelect;
export type RevisionRow = Prisma.revision_requestsGetPayload<{ select: typeof revisionSelect }>;

/** Deliverables a client may see: released statuses, on a project they can see. */
export function visibleDeliverableWhere(
  projectWhere: Prisma.projectsWhereInput,
): Prisma.deliverablesWhereInput {
  return {
    status: { in: [...CLIENT_DELIVERABLE_STATUSES] },
    service_requests: { projects: { AND: [{ deleted_at: null }, projectWhere] } },
  };
}

export const deliverablesRepository = {
  transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    return prisma.$transaction(fn, { timeout: 15_000 });
  },

  findVisibleRequest(requestId: string, projectWhere: Prisma.projectsWhereInput) {
    return prisma.service_requests.findFirst({
      where: { id: requestId, projects: { AND: [{ deleted_at: null }, projectWhere] } },
      select: { id: true },
    });
  },

  async listForRequest(input: {
    requestId: string;
    orderBy: Prisma.deliverablesOrderByWithRelationInput[];
    skip: number;
    take: number;
  }) {
    const where: Prisma.deliverablesWhereInput = {
      service_request_id: input.requestId,
      status: { in: [...CLIENT_DELIVERABLE_STATUSES] },
    };
    const [rows, count] = await prisma.$transaction([
      prisma.deliverables.findMany({
        where,
        select: deliverableSelect,
        orderBy: input.orderBy,
        skip: input.skip,
        take: input.take,
      }),
      prisma.deliverables.count({ where }),
    ]);
    return { rows, count };
  },

  findVisible(deliverableId: string, projectWhere: Prisma.projectsWhereInput) {
    return prisma.deliverables.findFirst({
      where: { id: deliverableId, ...visibleDeliverableWhere(projectWhere) },
      select: deliverableSelect,
    });
  },

  /** The highest client-visible version of a request (any format). */
  async latestVersion(requestId: string, db: Tx | typeof prisma = prisma): Promise<number> {
    const row = await db.deliverables.aggregate({
      where: { service_request_id: requestId, status: { in: [...CLIENT_DELIVERABLE_STATUSES] } },
      _max: { version: true },
    });
    return row._max.version ?? 0;
  },

  /** delivered -> approved, only if still delivered. */
  async markApproved(tx: Tx, deliverableId: string, notes?: string): Promise<boolean> {
    const now = new Date();
    const result = await tx.deliverables.updateMany({
      where: { id: deliverableId, status: 'delivered' },
      data: {
        status: 'approved',
        client_approved_at: now,
        updated_at: now,
        ...(notes !== undefined && { notes }),
      },
    });
    return result.count === 1;
  },

  requestStatuses(tx: Tx, projectId: string) {
    return tx.service_requests.findMany({
      where: { project_id: projectId },
      select: { status: true },
    });
  },

  async projectStatus(tx: Tx, projectId: string): Promise<string | null> {
    const row = await tx.projects.findUnique({
      where: { id: projectId },
      select: { status: true },
    });
    return row?.status ?? null;
  },

  /** Delivered deliverables whose automatic approval date has passed. */
  findAutoApprovable(now: Date) {
    return prisma.deliverables.findMany({
      where: {
        status: 'delivered',
        auto_complete_at: { lt: now },
        service_requests: { status: 'delivered' },
      },
      select: deliverableSelect,
      orderBy: { auto_complete_at: 'asc' },
      take: 200,
    });
  },

  /* Revisions -------------------------------------------------------------- */

  countOpenRevisions(deliverableId: string, db: Tx | typeof prisma = prisma) {
    return db.revision_requests.count({
      where: { deliverable_id: deliverableId, status: { in: [...OPEN_REVISION_STATUSES] } },
    });
  },

  createRevision(
    tx: Tx,
    data: {
      deliverableId: string;
      requestedBy: string;
      reasonType: string;
      isBillable: boolean;
      summary: string;
    },
  ) {
    return tx.revision_requests.create({
      data: {
        deliverable_id: data.deliverableId,
        requested_by: data.requestedBy,
        reason_type: data.reasonType,
        is_billable: data.isBillable,
        status: 'open',
        summary: data.summary,
      },
      select: { id: true },
    });
  },

  async createComments(
    tx: Tx,
    revisionId: string,
    authorId: string,
    comments: readonly {
      anchor_type: string;
      anchor_ms?: number | null;
      anchor_ref?: string | null;
      comment: string;
    }[],
  ) {
    if (!comments.length) return [];
    // One millisecond apart, so the comments keep the order they were sent in.
    const base = Date.now();
    return tx.revision_comments.createManyAndReturn({
      data: comments.map((c, i) => ({
        created_at: new Date(base + i),
        updated_at: new Date(base + i),
        revision_request_id: revisionId,
        author_id: authorId,
        anchor_type: c.anchor_type,
        anchor_ms: c.anchor_ms ?? null,
        anchor_ref: c.anchor_ref ?? null,
        comment: c.comment,
      })),
      select: { id: true },
    });
  },

  /** The most recent finished rework task (transcribe, translate, ...) of a request. */
  findReturnableTask(tx: Tx, requestId: string) {
    return tx.tasks.findFirst({
      where: {
        service_request_id: requestId,
        task_type: { in: [...REWORK_TASK_TYPES] },
        status: { in: ['approved', 'submitted'] },
      },
      select: { id: true, task_type: true, status: true, instructions: true, assignee_id: true },
      orderBy: [{ updated_at: 'desc' }, { created_at: 'desc' }],
    });
  },

  /**
   * After a revision request the review and delivery steps must be done again: approved
   * qa_review and deliver tasks go back to queued. Returns the tasks reopened.
   */
  async reopenStaffSteps(tx: Tx, requestId: string) {
    const tasks = await tx.tasks.findMany({
      where: {
        service_request_id: requestId,
        task_type: { in: ['qa_review', 'deliver'] },
        status: 'approved',
      },
      select: { id: true, task_type: true },
    });
    if (tasks.length) {
      await tx.tasks.updateMany({
        where: { id: { in: tasks.map((t) => t.id) }, status: 'approved' },
        data: { status: 'queued', approved_at: null, updated_at: new Date() },
      });
    }
    return tasks;
  },

  /** approved/submitted -> returned (the assignee stays). */
  async returnTask(tx: Tx, taskId: string, from: string, instructions: string): Promise<boolean> {
    const result = await tx.tasks.updateMany({
      where: { id: taskId, status: from },
      data: { status: 'returned', instructions, updated_at: new Date() },
    });
    return result.count === 1;
  },

  async listRevisions(input: {
    deliverableId: string;
    orderBy: Prisma.revision_requestsOrderByWithRelationInput[];
    skip: number;
    take: number;
  }) {
    const where = { deliverable_id: input.deliverableId };
    const [rows, count] = await prisma.$transaction([
      prisma.revision_requests.findMany({
        where,
        select: revisionSelect,
        orderBy: input.orderBy,
        skip: input.skip,
        take: input.take,
      }),
      prisma.revision_requests.count({ where }),
    ]);
    return { rows, count };
  },

  /** A revision on a deliverable the client may see, with the deliverable's project. */
  findVisibleRevision(revisionId: string, projectWhere: Prisma.projectsWhereInput) {
    return prisma.revision_requests.findFirst({
      where: { id: revisionId, deliverables: visibleDeliverableWhere(projectWhere) },
      select: {
        ...revisionSelect,
        deliverables: { select: deliverableSelect },
      },
    });
  },

  listComments(revisionId: string) {
    return prisma.revision_comments.findMany({
      where: { revision_request_id: revisionId },
      select: commentSelect,
      orderBy: [{ created_at: 'asc' }, { id: 'asc' }],
    });
  },

  findComment(commentId: string) {
    return prisma.revision_comments.findUnique({ where: { id: commentId }, select: commentSelect });
  },

  addComment(
    revisionId: string,
    authorId: string,
    data: {
      anchor_type: string;
      anchor_ms?: number | null;
      anchor_ref?: string | null;
      comment: string;
    },
  ) {
    return prisma.revision_comments.create({
      data: {
        revision_request_id: revisionId,
        author_id: authorId,
        anchor_type: data.anchor_type,
        anchor_ms: data.anchor_ms ?? null,
        anchor_ref: data.anchor_ref ?? null,
        comment: data.comment,
      },
      select: commentSelect,
    });
  },

  updateComment(commentId: string, data: { comment?: string; is_resolved?: boolean }) {
    return prisma.revision_comments.update({
      where: { id: commentId },
      data: { ...data, updated_at: new Date() },
      select: commentSelect,
    });
  },
};
