import { AppError, NotFoundError } from '../../../common/errors.js';
import type { AuthUser } from '../../../common/types.js';
import type { Scope } from '../../../config/permissions.js';
import { staffRequestWhere } from '../../../services/admin-scope.js';
import { auditService, type AuditContext } from '../../../services/audit.service.js';
import { notificationService } from '../../../services/notification.service.js';
import { settingsService } from '../../../services/settings.service.js';
import { changeStatus, recordStatusHistory } from '../../../services/status-machine.js';
import { MAX_OPEN_REVISIONS } from '../../deliverables/deliverables.service.js';
import { deliverEntity } from '../deliverables/deliverables.service.js';
import {
  adminRevisionsRepository as repo,
  type StaffCommentRow,
  type StaffRevisionRow,
} from './revisions.repository.js';
import type { DecisionBody } from './revisions.schema.js';

/*
 * Staff side of the client's revision requests (Prompt B6).
 *
 * A revision request reopens the work by itself when the client sends it (POST
 * /deliverables/{id}/revisions: the rework task is returned, quality review and delivery go
 * back to queued); that stays, because the client and linguist screens rely on it. Staff then
 * decide:
 *  - accept: confirms it (status in_progress); the reopened work goes ahead;
 *  - decline (reason required): status rejected, the reopened tasks go back to approved, the
 *    request returns to delivered (the project too when all its requests are out), the client
 *    gets a new review window and the revision_declined notification. Only while the revision
 *    is open, within revisions.decline_window_hours (default 72) of the request, and before
 *    the work was started again (every reopened task still returned or queued; otherwise
 *    409 REVISION_WORK_STARTED). When other revisions of the request are still open, only this
 *    one is declined and the request stays in revision.
 * The decision (with the reason) is kept in the audit log (revision.accept, revision.decline).
 */

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
/** Steps the revision puts back to queued; the rework task goes to returned. */
const STAFF_STEPS = new Set(['qa_review', 'deliver']);

interface Reopened {
  id: string;
  task_type: string;
  /** The status the task had before the revision reopened it. */
  from: string | null;
}

type Json = Record<string, unknown> | null;

/** What a revision reopened, from its creation audit entry (older entries: types only). */
async function reopenedFor(rows: readonly StaffRevisionRow[]): Promise<Map<string, Reopened[]>> {
  const entries = await repo.creationEntries(rows.map((r) => r.id));
  const out = new Map<string, Reopened[]>();
  for (const row of rows) {
    const after = (entries.find((e) => e.entity_id === row.id)?.after_data ?? null) as Json;
    const listed = after?.tasks_reopened;
    if (Array.isArray(listed)) {
      out.set(
        row.id,
        (listed as Reopened[]).map((t) => ({ id: t.id, task_type: t.task_type, from: t.from })),
      );
      continue;
    }
    // Before Prompt B6 only the returned task's id and the staff step types were kept.
    const reopened: Reopened[] = [];
    if (typeof after?.task_returned === 'string') {
      reopened.push({ id: after.task_returned, task_type: 'rework', from: null });
    }
    const types = Array.isArray(after?.staff_steps_reopened)
      ? (after.staff_steps_reopened as string[])
      : [];
    if (types.length) {
      const tasks = await repo.tasksOfTypes(row.deliverables.service_requests.id, types);
      reopened.push(...tasks.map((t) => ({ id: t.id, task_type: t.task_type, from: 'approved' })));
    }
    out.set(row.id, reopened);
  }
  return out;
}

function toComment(row: StaffCommentRow) {
  return {
    id: row.id,
    author: { id: row.users.id, full_name: row.users.full_name, user_type: row.users.user_type },
    anchor_type: row.anchor_type,
    anchor_ms: row.anchor_ms === null ? null : Number(row.anchor_ms),
    anchor_ref: row.anchor_ref,
    comment: row.comment,
    is_resolved: row.is_resolved,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

/** Builds the staff view of revisions (list items, or the detail with comments). */
async function present(rows: readonly StaffRevisionRow[], withComments: boolean) {
  if (!rows.length) return [];
  const requestIds = [...new Set(rows.map((r) => r.deliverables.service_requests.id))];
  const [reopened, decisions, openCounts, freeDays, windowHours, roundLists] = await Promise.all([
    reopenedFor(rows),
    repo.decisionEntries(rows.map((r) => r.id)),
    repo.openCounts([...new Set(rows.map((r) => r.deliverable_id))]),
    settingsService.revisionFreeWindowDays(),
    settingsService.revisionDeclineWindowHours(),
    Promise.all(requestIds.map((id) => repo.roundIds(id))),
  ]);
  const roundOf = new Map(roundLists.flatMap((ids) => ids.map((id, i) => [id, i + 1] as const)));
  const taskIds = [...new Set([...reopened.values()].flat().map((t) => t.id))];
  const tasks = new Map((await repo.tasks(taskIds)).map((t) => [t.id, t]));
  const now = Date.now();

  return Promise.all(
    rows.map(async (row) => {
      const deliverable = row.deliverables;
      const request = deliverable.service_requests;
      const decision = decisions.find((d) => d.entity_id === row.id);
      const decided = (decision?.after_data ?? null) as Json;
      const open = openCounts.get(deliverable.id) ?? 0;
      const freeEnds = deliverable.delivered_at
        ? new Date(deliverable.delivered_at.getTime() + freeDays * DAY_MS)
        : null;
      const declineUntil = new Date(row.created_at.getTime() + windowHours * HOUR_MS);
      // Why decline is refused now, with the code POST .../decision would answer (Prompt B7).
      const othersOpen = (openCounts.get(deliverable.id) ?? 0) > 1;
      const workStarted = (reopened.get(row.id) ?? []).some((t) => {
        const task = tasks.get(t.id);
        if (!task) return false;
        return STAFF_STEPS.has(task.task_type)
          ? task.status !== 'queued'
          : task.status !== 'returned';
      });
      const declineBlocked =
        row.status !== 'open'
          ? 'REVISION_ALREADY_DECIDED'
          : now > declineUntil.getTime()
            ? 'DECLINE_WINDOW_PASSED'
            : !othersOpen && (request.status !== 'revision_requested' || workStarted)
              ? 'REVISION_WORK_STARTED'
              : !othersOpen && deliverable.status !== 'delivered'
                ? 'DELIVERABLE_NOT_CURRENT'
                : null;
      return {
        id: row.id,
        round: roundOf.get(row.id) ?? null,
        status: row.status,
        reason_type: row.reason_type,
        summary: row.summary,
        is_billable: row.is_billable,
        requested_by: {
          id: row.users_revision_requests_requested_byTousers.id,
          full_name: row.users_revision_requests_requested_byTousers.full_name,
          email: row.users_revision_requests_requested_byTousers.email,
        },
        comment_count: row._count.revision_comments,
        created_at: row.created_at,
        updated_at: row.updated_at,
        resolved_at: row.resolved_at,
        resolved_by: row.users_revision_requests_resolved_byTousers,
        decision: decision
          ? {
              decision: decision.action === 'revision.accept' ? 'accept' : 'decline',
              reason: typeof decided?.reason === 'string' ? decided.reason : null,
              decided_by: decision.users,
              decided_at: decision.occurred_at,
            }
          : null,
        deliverable: {
          id: deliverable.id,
          version: deliverable.version,
          format: deliverable.format,
          status: deliverable.status,
          delivered_at: deliverable.delivered_at,
          auto_complete_at: deliverable.auto_complete_at,
          file: {
            id: deliverable.files.id,
            name: deliverable.files.original_name,
            mime_type: deliverable.files.mime_type,
            size_bytes: Number(deliverable.files.size_bytes),
          },
        },
        service_request: { id: request.id, reference: request.reference, status: request.status },
        project: {
          id: request.projects.id,
          reference: request.projects.reference,
          title: request.projects.title,
        },
        tasks_reopened: (reopened.get(row.id) ?? []).flatMap((t) => {
          const task = tasks.get(t.id);
          if (!task) return [];
          return [
            {
              id: task.id,
              reference: task.reference,
              task_type: task.task_type,
              status: task.status,
              assignee: task.users,
              reopened_from: t.from,
            },
          ];
        }),
        limits: {
          open_revision_limit: MAX_OPEN_REVISIONS,
          open_revisions: open,
          open_revisions_left: Math.max(0, MAX_OPEN_REVISIONS - open),
          free_window_days: freeDays,
          free_window_ends_at: freeEnds,
          within_free_window: freeEnds ? row.created_at <= freeEnds : null,
          decline_window_hours: windowHours,
          decline_until: declineUntil,
          can_decline: declineBlocked === null,
          // null when can_decline; else the error code a decline would get: DECLINE_WINDOW_PASSED,
          // REVISION_WORK_STARTED, DELIVERABLE_NOT_CURRENT or REVISION_ALREADY_DECIDED.
          decline_blocked_reason: declineBlocked,
        },
        ...(withComments && { comments: (await repo.comments(row.id)).map(toComment) }),
      };
    }),
  );
}

async function load(user: AuthUser, scope: Scope, revisionId: string) {
  const row = await repo.find(revisionId, staffRequestWhere(user, scope));
  if (!row) throw new NotFoundError('Revision request not found');
  return row;
}

export const adminRevisionsService = {
  /** Every revision of the request, oldest first (unpaginated: a request has few). */
  async listForRequest(user: AuthUser, scope: Scope, requestId: string) {
    const request = await repo.findRequest(requestId, staffRequestWhere(user, scope));
    if (!request) throw new NotFoundError('Service request not found');
    const results = await present(await repo.listForRequest(request.id), false);
    return { results };
  },

  async get(user: AuthUser, scope: Scope, revisionId: string) {
    const [result] = await present([await load(user, scope, revisionId)], true);
    return result;
  },

  async decide(
    user: AuthUser,
    scope: Scope,
    revisionId: string,
    body: DecisionBody,
    context: AuditContext,
  ) {
    const row = await load(user, scope, revisionId);
    const deliverable = row.deliverables;
    const request = deliverable.service_requests;
    const reopened = (await reopenedFor([row])).get(row.id) ?? [];
    const [windowHours, reviewDays] = await Promise.all([
      settingsService.revisionDeclineWindowHours(),
      settingsService.deliverableAutoCompleteDays(),
    ]);

    await repo.transaction(async (tx) => {
      const status = await repo.lockRevision(tx, row.id);
      if (status !== 'open') {
        throw new AppError(
          409,
          'REVISION_ALREADY_DECIDED',
          'This revision request was already answered',
          { status, reason: 'REVISION_ALREADY_DECIDED' },
        );
      }
      const now = new Date();
      if (body.decision === 'accept') {
        await repo.updateRevision(tx, row.id, {
          status: 'in_progress',
          isBillable: body.billable,
          now,
        });
        await auditService.log({
          action: 'revision.accept',
          entityType: 'revision_request',
          entityId: row.id,
          before: { status, is_billable: row.is_billable },
          after: {
            status: 'in_progress',
            is_billable: body.billable ?? row.is_billable,
            reason: body.reason ?? null,
          },
          context,
          tx,
        });
        return;
      }

      const declineUntil = new Date(row.created_at.getTime() + windowHours * HOUR_MS);
      if (now > declineUntil) {
        throw new AppError(
          409,
          'DECLINE_WINDOW_PASSED',
          `A revision request can be declined within ${windowHours} hours`,
          {
            reason: 'DECLINE_WINDOW_PASSED',
            decline_until: declineUntil.toISOString(),
            setting: 'revisions.decline_window_hours',
          },
        );
      }
      const requestStatus = await repo.lockRequest(tx, request.id);
      // With other revisions still open, the request stays in revision: only this one closes.
      const restore = (await repo.otherOpen(tx, request.id, row.id)) === 0;
      const restored: { id: string; task_type: string; from: string }[] = [];
      if (restore) {
        const current = await repo.taskStatuses(
          tx,
          reopened.map((t) => t.id),
        );
        // Every reopened task must still be as the revision left it.
        const started = current.filter((t) =>
          STAFF_STEPS.has(t.task_type) ? t.status !== 'queued' : t.status !== 'returned',
        );
        if (requestStatus !== 'revision_requested' || started.length) {
          throw new AppError(
            409,
            'REVISION_WORK_STARTED',
            'The work on this revision has started; it can no longer be declined',
            { reason: 'REVISION_WORK_STARTED', request_status: requestStatus, tasks: started },
          );
        }
        if (deliverable.status !== 'delivered') {
          throw new AppError(
            409,
            'DELIVERABLE_NOT_CURRENT',
            'The deliverable of this revision is no longer the delivered version',
            { reason: 'DELIVERABLE_NOT_CURRENT', status: deliverable.status },
          );
        }
        const note = `Revision declined: ${body.reason}`;
        for (const task of current) {
          if (await repo.approveTask(tx, task.id, task.status, now)) {
            await recordStatusHistory(tx, 'task', task.id, task.status, 'approved', user.id, note);
            restored.push({ id: task.id, task_type: task.task_type, from: task.status });
          }
        }
        await changeStatus(tx, 'service_request', request.id, 'delivered', {
          actor: 'staff',
          actorId: user.id,
          reason: note,
          expectedFrom: 'revision_requested',
        });
        const statuses = (await repo.requestStatuses(tx, request.project_id)).map((r) => r.status);
        const allOut = statuses.every((s) => ['delivered', 'completed', 'cancelled'].includes(s));
        const projectStatus = await repo.projectStatus(tx, request.project_id);
        if (allOut && projectStatus === 'in_progress') {
          await deliverEntity(
            tx,
            'project',
            request.project_id,
            projectStatus,
            user.id,
            'Revision declined: all requests delivered',
          );
        }
        await repo.restartReviewWindow(
          tx,
          deliverable.id,
          new Date(now.getTime() + reviewDays * DAY_MS),
          now,
        );
      }
      await repo.updateRevision(tx, row.id, {
        status: 'rejected',
        isBillable: body.billable,
        resolvedBy: user.id,
        now,
      });
      await auditService.log({
        action: 'revision.decline',
        entityType: 'revision_request',
        entityId: row.id,
        before: { status, is_billable: row.is_billable, request_status: requestStatus },
        after: {
          status: 'rejected',
          reason: body.reason,
          is_billable: body.billable ?? row.is_billable,
          request_status: restore ? 'delivered' : requestStatus,
          tasks_restored: restored,
        },
        context,
        tx,
      });
    });
    if (body.decision === 'decline') {
      notificationService.notifyRevisionDeclined({ revisionId: row.id, reason: body.reason! });
    }
    return this.get(user, scope, row.id);
  },
};
