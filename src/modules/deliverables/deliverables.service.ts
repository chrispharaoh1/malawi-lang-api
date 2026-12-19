import { AppError, NotFoundError } from '../../common/errors.js';
import { buildPage, orderByArgs, pageArgs } from '../../common/pagination.js';
import type { AuthUser } from '../../common/types.js';
import type { Scope } from '../../config/permissions.js';
import { env } from '../../config/env.js';
import { logger } from '../../lib/logger.js';
import { storage } from '../../lib/storage.js';
import { auditService, type AuditContext } from '../../services/audit.service.js';
import { assertCanManageBilling } from '../../services/billing-access.service.js';
import { canAccessFile } from '../../services/file-access.service.js';
import { notificationService } from '../../services/notification.service.js';
import { changeStatus, recordStatusHistory } from '../../services/status-machine.js';
import { projectVisibility } from '../projects/projects.service.js';
import {
  deliverablesRepository,
  type CommentRow,
  type DeliverableRow,
  type RevisionRow,
} from './deliverables.repository.js';
import type {
  CommentBody,
  CreateRevisionBody,
  ListDeliverablesQuery,
  ListRevisionsQuery,
  PatchCommentBody,
} from './deliverables.schema.js';
import { BOM, parseSubtitles } from './subtitle-parser.js';

/*
 * Client side of deliverables and revisions (API_Endpoints.md, Deliverables and revisions).
 * Seeing: the project's creator and members of its organisation (requests:view scope), only
 * deliverables that are delivered, approved or superseded; anything else is 404.
 * Approving and asking for revisions: the creator or an organisation owner, manager or
 * billing contact (403 PROJECT_OWNER_ONLY otherwise, via assertCanManageBilling).
 */

/** Largest file shown in the browser preview. */
export const PREVIEW_MAX_BYTES = 1024 * 1024;
export const MAX_OPEN_REVISIONS = 3;
/** Revision requests embedded in GET /deliverables/{id}, newest first. */
export const EMBEDDED_REVISIONS = 20;
const TEXT_FORMATS = new Set(['txt']);
const SUBTITLE_FORMATS = new Set(['srt', 'vtt']);

/* Responses ---------------------------------------------------------------- */

/**
 * The staff member's message sent with the delivery (POST /admin/deliverables/{id}/publish
 * message, stored in the file's quality_flags.delivery_message), or null. Only the text: who
 * wrote it is not shown to the client.
 */
function deliveryMessage(flags: unknown): string | null {
  const text = (flags as { delivery_message?: { text?: unknown } } | null)?.delivery_message?.text;
  return typeof text === 'string' && text.trim() ? text : null;
}

function toDeliverableResponse(row: DeliverableRow, latestVersion?: number) {
  const request = row.service_requests;
  return {
    id: row.id,
    service_request: { id: request.id, reference: request.reference, status: request.status },
    project: { id: request.projects.id, reference: request.projects.reference },
    version: row.version,
    format: row.format,
    status: row.status,
    ...(latestVersion !== undefined && { is_latest: row.version === latestVersion }),
    file: {
      id: row.files.id,
      name: row.files.original_name,
      size_bytes: Number(row.files.size_bytes),
      mime_type: row.files.mime_type,
    },
    delivery_message: deliveryMessage(row.files.quality_flags),
    delivered_at: row.delivered_at,
    approved_at: row.client_approved_at,
    auto_complete_at: row.status === 'delivered' ? row.auto_complete_at : null,
    created_at: row.created_at,
  };
}

function toCommentResponse(row: CommentRow) {
  return {
    id: row.id,
    revision_id: row.revision_request_id,
    author: { id: row.users.id, name: row.users.full_name, user_type: row.users.user_type },
    anchor_type: row.anchor_type,
    anchor_ms: row.anchor_ms === null ? null : Number(row.anchor_ms),
    anchor_ref: row.anchor_ref,
    comment: row.comment,
    is_resolved: row.is_resolved,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function toRevisionResponse(row: RevisionRow) {
  return {
    id: row.id,
    deliverable_id: row.deliverable_id,
    reason_type: row.reason_type,
    is_billable: row.is_billable,
    status: row.status,
    summary: row.summary,
    requested_by: {
      id: row.users_revision_requests_requested_byTousers.id,
      name: row.users_revision_requests_requested_byTousers.full_name,
    },
    comment_count: row._count.revision_comments,
    resolved_at: row.resolved_at,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

/* Loading ------------------------------------------------------------------ */

async function loadDeliverable(
  user: AuthUser,
  scope: Scope,
  deliverableId: string,
): Promise<DeliverableRow> {
  const row = await deliverablesRepository.findVisible(
    deliverableId,
    projectVisibility(user, scope),
  );
  if (!row) throw new NotFoundError('Deliverable not found');
  return row;
}

async function loadRevision(user: AuthUser, scope: Scope, revisionId: string) {
  const row = await deliverablesRepository.findVisibleRevision(
    revisionId,
    projectVisibility(user, scope),
  );
  if (!row) throw new NotFoundError('Revision request not found');
  return row;
}

function assertRevisionOpen(status: string): void {
  if (status !== 'open' && status !== 'in_progress') {
    throw new AppError(409, 'REVISION_CLOSED', 'This revision request is closed', { status });
  }
}

/* Approval (client and automatic) ------------------------------------------ */

/**
 * Approves a delivered deliverable in one transaction: the deliverable becomes approved, its
 * service request completed, and the project completed when every request is completed or
 * cancelled (at least one completed). Used by the client approval and by housekeeping.
 */
async function completeDeliverable(
  deliverable: DeliverableRow,
  actor: { id: string | null; kind: 'client' | 'system' },
  context: AuditContext,
  note?: string,
): Promise<void> {
  const request = deliverable.service_requests;
  const project = request.projects;
  const reason =
    actor.kind === 'system'
      ? `Deliverable v${deliverable.version} approved automatically`
      : `Deliverable v${deliverable.version} approved by the client`;

  await deliverablesRepository.transaction(async (tx) => {
    const notes = note ? [deliverable.notes, note].filter(Boolean).join('\n') : undefined;
    if (!(await deliverablesRepository.markApproved(tx, deliverable.id, notes))) {
      throw new AppError(
        409,
        'DELIVERABLE_ALREADY_APPROVED',
        'This deliverable was already answered',
      );
    }
    await changeStatus(tx, 'service_request', request.id, 'completed', {
      actorId: actor.id,
      actor: actor.kind,
      reason,
      expectedFrom: 'delivered',
    });

    const statuses = (await deliverablesRepository.requestStatuses(tx, project.id)).map(
      (r) => r.status,
    );
    const allDone = statuses.every((s) => s === 'completed' || s === 'cancelled');
    if (allDone && statuses.includes('completed')) {
      const projectStatus = await deliverablesRepository.projectStatus(tx, project.id);
      if (projectStatus === 'delivered') {
        await changeStatus(tx, 'project', project.id, 'completed', {
          actorId: actor.id,
          actor: 'system',
          reason: 'All requests completed',
          expectedFrom: 'delivered',
          data: { completed_at: new Date() },
        });
      }
    }

    await auditService.log({
      action: actor.kind === 'system' ? 'deliverable.auto_approve' : 'deliverable.approve',
      entityType: 'deliverable',
      entityId: deliverable.id,
      before: { status: deliverable.status, request_status: request.status },
      after: { status: 'approved', request_status: 'completed' },
      context,
      tx,
    });
  });
  notificationService.notifyDeliverableApproved({
    deliverableId: deliverable.id,
    automatic: actor.kind === 'system',
  });
}

/** Approval needs a delivered deliverable on a delivered request. */
function assertApprovable(deliverable: DeliverableRow): void {
  if (deliverable.status === 'approved') {
    throw new AppError(409, 'DELIVERABLE_ALREADY_APPROVED', 'This deliverable is already approved');
  }
  if (deliverable.status !== 'delivered') {
    throw new AppError(
      409,
      'DELIVERABLE_NOT_CURRENT',
      'A newer version replaced this deliverable',
      { status: deliverable.status },
    );
  }
  if (deliverable.service_requests.status !== 'delivered') {
    throw new AppError(
      409,
      'REQUEST_NOT_DELIVERED',
      'This request is not waiting for your approval',
      { request_status: deliverable.service_requests.status },
    );
  }
}

/* Service ------------------------------------------------------------------ */

export const deliverablesService = {
  async listForRequest(
    user: AuthUser,
    scope: Scope,
    requestId: string,
    query: ListDeliverablesQuery,
    url: string,
  ) {
    const request = await deliverablesRepository.findVisibleRequest(
      requestId,
      projectVisibility(user, scope),
    );
    if (!request) throw new NotFoundError('Service request not found');
    const [{ rows, count }, latest] = await Promise.all([
      deliverablesRepository.listForRequest({
        requestId,
        orderBy: orderByArgs(query.sort),
        ...pageArgs(query),
      }),
      deliverablesRepository.latestVersion(requestId),
    ]);
    return buildPage(
      rows.map((row) => toDeliverableResponse(row, latest)),
      count,
      query,
      url,
    );
  },

  async get(user: AuthUser, scope: Scope, deliverableId: string) {
    const row = await loadDeliverable(user, scope, deliverableId);
    const [latest, revisions] = await Promise.all([
      deliverablesRepository.latestVersion(row.service_request_id),
      // The review screen shows the change requests with the deliverable; the full list (and
      // older ones) stays at GET /deliverables/{id}/revisions.
      deliverablesRepository.listRevisions({
        deliverableId: row.id,
        orderBy: [{ created_at: 'desc' }],
        skip: 0,
        take: EMBEDDED_REVISIONS,
      }),
    ]);
    return {
      ...toDeliverableResponse(row, latest),
      revisions: revisions.rows.map(toRevisionResponse),
      revision_count: revisions.count,
    };
  },

  /**
   * In-browser preview: text for txt, cues for srt and vtt (at most 1 MB is read), and a
   * pointer to the download for everything else.
   * TODO(phase-2): voice-over line lists (audio deliverables with their script lines).
   */
  async content(user: AuthUser, scope: Scope, deliverableId: string) {
    const row = await loadDeliverable(user, scope, deliverableId);
    const format = row.format.toLowerCase();
    const file = {
      file_id: row.files.id,
      file_name: row.files.original_name,
      size_bytes: Number(row.files.size_bytes),
    };
    if (!TEXT_FORMATS.has(format) && !SUBTITLE_FORMATS.has(format)) {
      return {
        type: 'file' as const,
        format,
        ...file,
        hint: 'This format cannot be shown in the browser. Download the file to open it.',
      };
    }
    if (file.size_bytes > PREVIEW_MAX_BYTES) {
      throw new AppError(
        413,
        'CONTENT_TOO_LARGE_FOR_PREVIEW',
        'This file is too large to preview; download it instead',
        { size_bytes: file.size_bytes, max_bytes: PREVIEW_MAX_BYTES },
      );
    }
    const text = await readText(row.files.storage_key);
    if (SUBTITLE_FORMATS.has(format)) {
      return { type: 'subtitles' as const, format, ...file, cues: parseSubtitles(text) };
    }
    return { type: 'text' as const, format, ...file, text };
  },

  /** Short-lived signed URL for the deliverable's file; writes deliverable.download. */
  async download(user: AuthUser, scope: Scope, deliverableId: string, context: AuditContext) {
    const row = await loadDeliverable(user, scope, deliverableId);
    const file = row.files;
    const allowed = await canAccessFile(
      user,
      {
        id: file.id,
        kind: file.kind,
        uploaded_by: file.uploaded_by,
        deleted_at: file.deleted_at,
        project: row.service_requests.projects,
      },
      'download',
    );
    if (!allowed) throw new NotFoundError('Deliverable not found');
    if (file.scan_status === 'infected') {
      throw new AppError(
        409,
        'FILE_INFECTED',
        'This file failed the virus check and cannot be downloaded',
      );
    }
    if (file.upload_status !== 'complete') {
      throw new AppError(409, 'FILE_NOT_READY', 'This file is not ready yet');
    }
    const expiresIn = env.SIGNED_URL_TTL_SECONDS;
    const url = await storage().signDownloadUrl(file.storage_key, {
      expiresIn,
      filename: file.original_name,
      disposition: 'attachment',
      contentType: file.mime_type,
    });
    await auditService.log({
      action: 'deliverable.download',
      entityType: 'deliverable',
      entityId: row.id,
      before: null,
      after: { file_id: file.id, file_name: file.original_name, version: row.version },
      context,
    });
    return {
      url,
      expires_in: expiresIn,
      expires_at: new Date(Date.now() + expiresIn * 1000).toISOString(),
      file_name: file.original_name,
    };
  },

  async approve(user: AuthUser, scope: Scope, deliverableId: string, context: AuditContext) {
    const row = await loadDeliverable(user, scope, deliverableId);
    await assertCanManageBilling(user, row.service_requests.projects);
    assertApprovable(row);
    await completeDeliverable(row, { id: user.id, kind: 'client' }, context);
    return this.get(user, scope, deliverableId);
  },

  async requestRevision(
    user: AuthUser,
    scope: Scope,
    deliverableId: string,
    body: CreateRevisionBody,
    context: AuditContext,
  ) {
    const row = await loadDeliverable(user, scope, deliverableId);
    const request = row.service_requests;
    await assertCanManageBilling(user, request.projects);
    if (row.status !== 'delivered') {
      throw new AppError(
        409,
        'DELIVERABLE_NOT_CURRENT',
        'Revisions can only be requested on the latest delivered version',
        { status: row.status },
      );
    }
    if (row.version < (await deliverablesRepository.latestVersion(request.id))) {
      throw new AppError(409, 'DELIVERABLE_NOT_CURRENT', 'A newer version exists');
    }
    if (request.status !== 'delivered') {
      throw new AppError(
        409,
        'REQUEST_NOT_DELIVERED',
        'This request is not waiting for your review',
        { request_status: request.status },
      );
    }
    if ((await deliverablesRepository.countOpenRevisions(row.id)) >= MAX_OPEN_REVISIONS) {
      throw new AppError(
        409,
        'REVISION_LIMIT_REACHED',
        `At most ${MAX_OPEN_REVISIONS} open revision requests per deliverable`,
      );
    }

    const revision = await deliverablesRepository.transaction(async (tx) => {
      const created = await deliverablesRepository.createRevision(tx, {
        deliverableId: row.id,
        requestedBy: user.id,
        reasonType: body.reason_type,
        // Changes of mind are billable by default; staff can adjust it later.
        isBillable: body.reason_type === 'change',
        summary: body.summary,
      });
      await deliverablesRepository.createComments(tx, created.id, user.id, body.comments);
      await changeStatus(tx, 'service_request', request.id, 'revision_requested', {
        actorId: user.id,
        actor: 'client',
        reason: `Revision requested on v${row.version}`,
        expectedFrom: 'delivered',
      });
      if ((await deliverablesRepository.projectStatus(tx, request.project_id)) === 'delivered') {
        await changeStatus(tx, 'project', request.project_id, 'in_progress', {
          actorId: user.id,
          actor: 'system',
          reason: `Revision requested on ${request.reference}`,
          expectedFrom: 'delivered',
        });
      }
      // Send the work back to whoever did it (no tasks yet: nothing to return).
      const task = await deliverablesRepository.findReturnableTask(tx, request.id);
      if (task) {
        const note = `Revision requested (${new Date().toISOString().slice(0, 10)}, ${body.reason_type}): ${body.summary}`;
        await deliverablesRepository.returnTask(
          tx,
          task.id,
          task.status,
          task.instructions ? `${task.instructions}\n\n${note}` : note,
        );
        await recordStatusHistory(
          tx,
          'task',
          task.id,
          task.status,
          'returned',
          user.id,
          `Revision requested on v${row.version}`,
        );
      }
      // Quality review and delivery are done again for the new version.
      const reopened = await deliverablesRepository.reopenStaffSteps(tx, request.id);
      for (const step of reopened) {
        await recordStatusHistory(
          tx,
          'task',
          step.id,
          'approved',
          'queued',
          user.id,
          `Revision requested on v${row.version}`,
        );
      }
      await auditService.log({
        action: 'revision.create',
        entityType: 'revision_request',
        entityId: created.id,
        before: { request_status: request.status },
        after: {
          deliverable_id: row.id,
          reason_type: body.reason_type,
          comments: body.comments.length,
          request_status: 'revision_requested',
          task_returned: task?.id ?? null,
          staff_steps_reopened: reopened.map((t) => t.task_type),
          // Read by staff (GET /admin/revisions/{id} tasks_reopened) and undone by a decline.
          tasks_reopened: [
            ...(task ? [{ id: task.id, task_type: task.task_type, from: task.status }] : []),
            ...reopened.map((t) => ({ id: t.id, task_type: t.task_type, from: 'approved' })),
          ],
        },
        context,
        tx,
      });
      return created;
    });
    notificationService.notifyRevisionRequested({ revisionId: revision.id });
    return this.getRevision(user, scope, revision.id);
  },

  async listRevisions(
    user: AuthUser,
    scope: Scope,
    deliverableId: string,
    query: ListRevisionsQuery,
    url: string,
  ) {
    const row = await loadDeliverable(user, scope, deliverableId);
    const { rows, count } = await deliverablesRepository.listRevisions({
      deliverableId: row.id,
      orderBy: orderByArgs(query.sort),
      ...pageArgs(query),
    });
    return buildPage(rows.map(toRevisionResponse), count, query, url);
  },

  async getRevision(user: AuthUser, scope: Scope, revisionId: string) {
    const revision = await loadRevision(user, scope, revisionId);
    const comments = await deliverablesRepository.listComments(revision.id);
    return {
      ...toRevisionResponse(revision),
      deliverable: toDeliverableResponse(revision.deliverables),
      comments: comments.map(toCommentResponse),
    };
  },

  async addComment(user: AuthUser, scope: Scope, revisionId: string, body: CommentBody) {
    const revision = await loadRevision(user, scope, revisionId);
    await assertCanManageBilling(user, revision.deliverables.service_requests.projects);
    assertRevisionOpen(revision.status);
    return toCommentResponse(await deliverablesRepository.addComment(revision.id, user.id, body));
  },

  /**
   * The author may change the text; anyone allowed to manage the project may mark it
   * resolved or not. Only while the revision is open or in progress.
   */
  async patchComment(user: AuthUser, scope: Scope, commentId: string, body: PatchCommentBody) {
    const comment = await deliverablesRepository.findComment(commentId);
    if (!comment) throw new NotFoundError('Comment not found');
    // 404 too when the revision is not visible to this user.
    const revision = await loadRevision(user, scope, comment.revision_request_id).catch(() => {
      throw new NotFoundError('Comment not found');
    });
    await assertCanManageBilling(user, revision.deliverables.service_requests.projects);
    assertRevisionOpen(revision.status);
    if (body.comment !== undefined && comment.author_id !== user.id) {
      throw new AppError(403, 'COMMENT_AUTHOR_ONLY', 'Only the author can change this comment');
    }
    return toCommentResponse(await deliverablesRepository.updateComment(comment.id, body));
  },
};

/** Reads a stored text file (at most PREVIEW_MAX_BYTES + 1 bytes) as UTF-8. */
export async function readText(storageKey: string): Promise<string> {
  const stream = await storage().getObjectStream(storageKey);
  if (!stream) throw new AppError(409, 'FILE_NOT_READY', 'The file is not in storage');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream) {
    const buffer = chunk as Buffer;
    chunks.push(buffer);
    size += buffer.length;
    if (size > PREVIEW_MAX_BYTES) {
      stream.destroy();
      throw new AppError(
        413,
        'CONTENT_TOO_LARGE_FOR_PREVIEW',
        'This file is too large to preview; download it instead',
        { max_bytes: PREVIEW_MAX_BYTES },
      );
    }
  }
  return Buffer.concat(chunks).toString('utf8').replace(BOM, '');
}

/**
 * Housekeeping: delivered deliverables whose auto_complete_at has passed are approved by the
 * system exactly like a client approval (with a note, history and a staff notification).
 * Safe to run twice. Returns the count.
 */
export async function autoApproveDeliverables(now = new Date()): Promise<number> {
  let count = 0;
  const context: AuditContext = { actorId: null, ipAddress: null, userAgent: null };
  for (const row of await deliverablesRepository.findAutoApprovable(now)) {
    try {
      await completeDeliverable(
        row,
        { id: null, kind: 'system' },
        context,
        `Approved automatically on ${now.toISOString().slice(0, 10)}: no answer from the client by ${row.auto_complete_at?.toISOString().slice(0, 10)}.`,
      );
      count += 1;
    } catch (err) {
      // Answered meanwhile, or the project changed: skip it.
      logger.warn(
        {
          event: 'deliverable.auto_approve_skipped',
          deliverable_id: row.id,
          error: (err as Error).message,
        },
        'Deliverable not auto-approved',
      );
    }
  }
  return count;
}
