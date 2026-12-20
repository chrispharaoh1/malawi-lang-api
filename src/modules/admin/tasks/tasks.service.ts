import type { Prisma } from '@prisma/client';
import { AppError, ConflictError, NotFoundError } from '../../../common/errors.js';
import { Decimal, formatMoney, roundMoney } from '../../../common/money.js';
import { buildPage, orderByArgs, pageArgs, parseSort } from '../../../common/pagination.js';
import type { AuthUser } from '../../../common/types.js';
import type { Scope } from '../../../config/permissions.js';
import {
  DEFAULT_PIPELINES,
  isStaffTaskType,
  TASK_LANGUAGE_SIDE,
  toPipeline,
  type PipelineStep,
  type TaskType,
} from '../../../config/pipelines.js';
import { staffRequestWhere, staffTaskWhere } from '../../../services/admin-scope.js';
import { auditService, type AuditContext } from '../../../services/audit.service.js';
import { notificationService } from '../../../services/notification.service.js';
import { effectiveScope, getUserPermissions } from '../../../services/permission.service.js';
import { settingsService } from '../../../services/settings.service.js';
import { reviewChecks, type CheckItem } from '../../../services/review-checks.js';
import {
  computeSubmissionWarnings,
  encodeReview,
  readSubmissionSnapshot,
  roundsOf,
  submissionContent,
  taskReviewService,
  workKind,
  type ReviewComment,
} from '../../../services/task-review.service.js';
import {
  canTransitionTask,
  isTaskReady,
  recordStatusHistory,
} from '../../../services/status-machine.js';
import {
  blockState,
  byRequest,
  taskTitle,
  type BlockState,
  type SiblingTask,
} from '../../../services/task-blocking.js';
import { formatQuantity, formatUnitPrice } from '../../invoices/invoices.mapper.js';
import { dayRange } from '../requests/requests.service.js';
import {
  tasksRepository as repo,
  type RequestForTasks,
  type TaskDetailRow,
  type TaskRow,
} from './tasks.repository.js';
import {
  TASK_SORTS,
  type AddTaskBody,
  type AssignTaskBody,
  type ListTasksQuery,
  type PatchTaskBody,
  type TaskStatusBody,
} from './tasks.schema.js';

/*
 * Admin > Tasks and assignment (API_Endpoints.md, Phase 1). Staff only (requireStaff on
 * /admin); scope "own" limits tasks to those assigned to the staff member or belonging to a
 * request in their scope (services/admin-scope.ts).
 * TODO(phase-2): GET /admin/tasks/board, POST /admin/tasks/bulk-assign and
 * GET /admin/tasks/{id}/suggested-linguists.
 */

/** Requests whose tasks can be generated (work paid for or approved to start). */
const GENERATE_FROM = new Set(['queued', 'in_progress']);
/** Requests that can take an extra task. */
const ADD_TO = new Set(['queued', 'in_progress', 'quality_review', 'revision_requested']);
/** Statuses in which a task's deadline, instructions and pay can change. */
const EDITABLE = new Set(['queued', 'in_progress', 'returned']);
/** Tasks that are finished one way or another. */
const CLOSED = new Set(['approved', 'cancelled']);
/** Work still to do (for the overdue filter). */
const OPEN_WORK = ['queued', 'in_progress', 'returned'];
/**
 * Staff steps that may be skipped (POST /status to "skipped" with a reason). The quality
 * review is never skipped: it is what the client pays for (delivery also needs it approved).
 */
const SKIPPABLE = new Set(['intake_check', 'deliver']);
/** Task statuses whose work a reviewer can read (GET /admin/tasks/{id}/work). */
const REVIEWABLE = new Set(['submitted', 'returned', 'approved']);
/** Reassigning these puts the work back in the queue for the new assignee. */
const REQUEUE_ON_REASSIGN = new Set(['in_progress', 'submitted']);

/**
 * A warning on a successful call (HTTP 200: the change was made). `fix` names the call that
 * clears it; `settings` the settings that would have avoided it.
 */
type Warning = {
  code: string;
  message: string;
  fix?: { method: 'PATCH'; path: string; field: string };
  settings?: string[];
};

/** NO_PAY_RATE: a linguist task without a rate (assigned or approved anyway). */
function noPayRate(taskId: string, serviceCode: string, what: string): Warning {
  return {
    code: 'NO_PAY_RATE',
    message: `${what} The task has no pay rate: the linguist's skill has no rate_override and neither "pay.task_rates.${serviceCode}" nor "pay.default_rate.${serviceCode}" gives one. Set pay_rate with PATCH /admin/tasks/${taskId}; payouts wait until it is set.`,
    fix: { method: 'PATCH', path: `/admin/tasks/${taskId}`, field: 'pay_rate' },
    settings: [`pay.task_rates.${serviceCode}`, `pay.default_rate.${serviceCode}`],
  };
}

/** Pay rates from skills and settings are in MWK (settings pay.*). */
const PAY_SETTING_CURRENCY = 'MWK';

/* ------------------------------------------------------------------------- */
/* Helpers                                                                   */
/* ------------------------------------------------------------------------- */

/**
 * Due dates spread over the time left: with n tasks, task i (1..n) is due at
 * now + (due - now) * i / n, so the last one is due at the request's due_at. A due date
 * already past gives every task that date; no due date gives null.
 */
export function spreadDueDates(
  count: number,
  dueAt: Date | null,
  now = new Date(),
): (Date | null)[] {
  if (!dueAt) return Array.from({ length: count }, () => null);
  const span = dueAt.getTime() - now.getTime();
  if (span <= 0) return Array.from({ length: count }, () => new Date(dueAt));
  return Array.from(
    { length: count },
    (_, i) => new Date(now.getTime() + Math.round((span * (i + 1)) / count)),
  );
}

/** The service's pipeline: the settings override if valid, else the default. */
async function pipelineFor(serviceCode: string): Promise<PipelineStep[]> {
  const custom = await settingsService.taskPipeline(serviceCode);
  if (custom) return custom;
  const steps = DEFAULT_PIPELINES[serviceCode];
  if (!steps) {
    throw new AppError(
      422,
      'NO_PIPELINE',
      `There is no task pipeline for the service "${serviceCode}". Add the setting "tasks.pipeline.${serviceCode}" or add tasks one by one.`,
      { service: serviceCode },
    );
  }
  return toPipeline(steps);
}

const payAmount = (rate: string | Decimal | null, quantity: string | Decimal) =>
  rate === null ? null : roundMoney(new Decimal(rate).times(quantity));

export function toTask(row: TaskRow, block: BlockState, round = 0) {
  const request = row.service_requests;
  return {
    id: row.id,
    reference: row.reference,
    task_type: row.task_type,
    title: taskTitle(row.task_type),
    staff_only: isStaffTaskType(row.task_type),
    sequence: row.sequence,
    status: row.status,
    ...block,
    due_at: row.due_at,
    is_overdue: row.due_at !== null && row.due_at < new Date() && OPEN_WORK.includes(row.status),
    assignee: row.users,
    assigned_at: row.assigned_at,
    started_at: row.started_at,
    submitted_at: row.submitted_at,
    approved_at: row.approved_at,
    /** Submissions so far (round n = the n-th submission; 0 = never submitted). */
    round,
    /** The request's priority (low, normal, high, urgent). */
    priority: request.priority,
    /** The request's languages (target null for services without one). */
    language_pair: {
      source: request.languages_service_requests_source_language_idTolanguages,
      target: request.languages_service_requests_target_language_idTolanguages,
    },
    pay: {
      unit: row.pay_unit,
      rate: row.pay_rate === null ? null : formatUnitPrice(row.pay_rate),
      amount: row.pay_amount === null ? null : formatMoney(row.pay_amount),
      currency: row.currency,
      /** A linguist task with no rate: it can be worked and approved, but not paid out. */
      rate_missing: !isStaffTaskType(row.task_type) && row.pay_rate === null,
    },
    request: {
      id: request.id,
      reference: request.reference,
      status: request.status,
      service: request.services,
      quantity: formatQuantity(request.quantity),
      unit: request.unit,
    },
    project: request.projects,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function toTaskDetail(
  row: TaskDetailRow,
  extra: {
    history: Awaited<ReturnType<typeof repo.statusHistory>>;
    siblings: Awaited<ReturnType<typeof repo.siblings>>;
    waitForStaffSteps: boolean;
    round: number;
  },
) {
  const request = row.service_requests;
  const file = request.files;
  const base = toTask(
    row,
    blockState(row, extra.siblings, {
      waitForStaffSteps: extra.waitForStaffSteps,
      audience: 'staff',
    }),
    extra.round,
  );
  return {
    ...base,
    instructions: row.instructions,
    time_spent_seconds: row.time_spent_seconds,
    is_ready: isTaskReady(row, extra.siblings, { waitForStaffSteps: extra.waitForStaffSteps }),
    request: {
      ...base.request,
      priority: request.priority,
      due_at: request.due_at,
      source_language:
        request.languages_service_requests_source_language_idTolanguages?.code ?? null,
      target_language:
        request.languages_service_requests_target_language_idTolanguages?.code ?? null,
    },
    project: {
      id: request.projects.id,
      reference: request.projects.reference,
      title: request.projects.title,
      status: request.projects.status,
      is_confidential: request.projects.is_confidential,
      deadline_at: request.projects.deadline_at,
      client: request.projects.users_projects_client_user_idTousers,
    },
    file: file
      ? {
          id: file.id,
          name: file.original_name,
          duration_seconds: file.duration_seconds === null ? null : Number(file.duration_seconds),
        }
      : null,
    /**
     * Status changes, oldest first. from, to, actor and at (Prompt B5) repeat from_status,
     * to_status, changed_by and changed_at, which are kept for existing callers.
     */
    history: extra.history.map((h) => ({
      id: Number(h.id),
      from: h.from_status,
      to: h.to_status,
      reason: h.reason,
      actor: h.users ? { id: h.users.id, name: h.users.full_name } : null,
      at: h.changed_at,
      from_status: h.from_status,
      to_status: h.to_status,
      changed_at: h.changed_at,
      changed_by: h.users,
    })),
    sequence_tasks: extra.siblings.map((s) => ({
      id: s.id,
      reference: s.reference,
      task_type: s.task_type,
      sequence: s.sequence,
      status: s.status,
      assignee: s.users,
    })),
  };
}

const auditFields = (row: TaskRow) => ({
  status: row.status,
  assignee_id: row.assignee_id,
  due_at: row.due_at,
  pay_unit: row.pay_unit,
  pay_rate: row.pay_rate?.toString() ?? null,
  pay_amount: row.pay_amount?.toString() ?? null,
});

/** toTask for several rows, with blocked / blocked_by / unblock_hint from their requests. */
async function withBlocks(rows: readonly TaskRow[]) {
  const [siblings, waitForStaffSteps, rounds] = await Promise.all([
    repo.siblingsOf(rows.map((r) => r.service_request_id)),
    settingsService.waitForStaffSteps(),
    roundsOf(rows.map((r) => r.id)),
  ]);
  const grouped = byRequest(siblings);
  return rows.map((row) =>
    toTask(
      row,
      blockState(row, grouped.get(row.service_request_id) ?? [], {
        waitForStaffSteps,
        audience: 'staff',
      }),
      rounds.get(row.id) ?? 0,
    ),
  );
}

const oneTask = async (row: TaskRow) => (await withBlocks([row]))[0];

/** Queued tasks of the request that wait for an earlier step. */
function blockedIds(siblings: readonly SiblingTask[], waitForStaffSteps: boolean): Set<string> {
  return new Set(
    siblings
      .filter((t) => blockState(t, siblings, { waitForStaffSteps, audience: 'staff' }).blocked)
      .map((t) => t.id),
  );
}

async function loadTask(user: AuthUser, scope: Scope, taskId: string): Promise<TaskRow> {
  const row = await repo.findInScope(taskId, staffTaskWhere(user, scope));
  if (!row) throw new NotFoundError('Task not found');
  return row;
}

async function loadRequest(user: AuthUser, scope: Scope, requestId: string) {
  const row = await repo.findRequest(requestId, staffRequestWhere(user, scope));
  if (!row) throw new NotFoundError('Service request not found');
  return row;
}

function notReady(request: RequestForTasks, allowed: Set<string>): AppError {
  return new AppError(
    409,
    'REQUEST_NOT_READY_FOR_TASKS',
    `Tasks cannot be created while the request is "${request.status}"`,
    { status: request.status, allowed: [...allowed] },
  );
}

const notEligible = (message: string, reason: string, assigneeId: string) =>
  new AppError(409, 'ASSIGNEE_NOT_ELIGIBLE', message, { assignee_id: assigneeId, reason });

/**
 * Checks the person can take the task and works out their pay rate.
 *  - staff task types (intake_check, qa_review, deliver): an active staff user who holds
 *    tasks:work or tasks:view;
 *  - other types: an active linguist with a profile and a skill for the request's service
 *    in the right language (TASK_LANGUAGE_SIDE); availability "away" is refused, "busy" is a
 *    warning; confidential projects need a signed NDA.
 * Pay (linguist tasks): the skill's rate_override, else settings "pay.task_rates.<service>"
 * for the task type, else "pay.default_rate.<service>" (all MWK).
 */
async function checkAssignee(
  task: TaskRow,
  request: RequestForTasks,
  assigneeId: string,
): Promise<{ rate: string | null; warnings: Warning[]; staffTask: boolean }> {
  const person = await repo.findAssignee(assigneeId, request.service_id);
  const active = person && person.status === 'active' && !person.deleted_at;
  const warnings: Warning[] = [];

  if (isStaffTaskType(task.task_type)) {
    if (!active || person.user_type !== 'staff') {
      throw notEligible(
        `A ${task.task_type} task is done by staff: choose an active staff member`,
        'not_staff',
        assigneeId,
      );
    }
    const permissions = await getUserPermissions(person.id);
    if (!('tasks:work' in permissions) && !('tasks:view' in permissions)) {
      throw notEligible(
        'This staff member cannot work on tasks (needs tasks:work or tasks:view)',
        'missing_permission',
        assigneeId,
      );
    }
    return { rate: null, warnings, staffTask: true };
  }

  if (!active || person.user_type !== 'linguist') {
    throw notEligible('Choose an active linguist for this task', 'not_linguist', assigneeId);
  }
  const profile = person.linguist_profiles;
  if (!profile) {
    throw notEligible('This linguist has no linguist profile yet', 'no_profile', assigneeId);
  }
  const side = TASK_LANGUAGE_SIDE[task.task_type as TaskType];
  const languages = [
    ...(side !== 'target' ? [request.source_language_id] : []),
    ...(side !== 'source' ? [request.target_language_id] : []),
  ].filter((id): id is string => Boolean(id));
  const skills = profile.linguist_skills.filter((s) => languages.includes(s.language_id));
  if (!skills.length) {
    throw notEligible(
      `This linguist has no ${request.services.name} skill in the ${side === 'either' ? 'source or target' : side} language`,
      'no_skill',
      assigneeId,
    );
  }
  if (profile.availability === 'away') {
    throw new AppError(409, 'LINGUIST_UNAVAILABLE', 'This linguist is set to "away"', {
      assignee_id: assigneeId,
      availability: profile.availability,
    });
  }
  if (profile.availability === 'busy') {
    warnings.push({ code: 'LINGUIST_BUSY', message: 'This linguist is marked as busy' });
  }
  if (request.projects.is_confidential && !profile.nda_signed_at) {
    throw new AppError(
      409,
      'NDA_REQUIRED',
      'The project is confidential and this linguist has not signed an NDA',
      { assignee_id: assigneeId },
    );
  }
  const skillRate = skills.find((s) => s.rate_override !== null)?.rate_override ?? null;
  const rate =
    skillRate !== null
      ? skillRate.toString()
      : (await settingsService.taskPayRate(request.services.code, task.task_type)).rate;
  return { rate, warnings, staffTask: false };
}

/**
 * Line comments must point at segments or cues of the task's request (current transcript or
 * track): 422 INVALID_COMMENT_TARGET lists the ones that do not.
 */
async function checkCommentTargets(row: TaskRow, comments: readonly ReviewComment[]) {
  const unknown: { target_type: string; target_id: string }[] = [];
  for (const type of ['segment', 'cue'] as const) {
    const ids = comments.filter((c) => c.target_type === type).map((c) => c.target_id);
    const found = await taskReviewService.targetIds(row.service_request_id, type, ids);
    for (const id of ids) if (!found.has(id)) unknown.push({ target_type: type, target_id: id });
  }
  if (unknown.length) {
    throw new AppError(
      422,
      'INVALID_COMMENT_TARGET',
      "Some comments point at lines that are not part of this task's work",
      { unknown },
    );
  }
}

/**
 * After a move: the assignee hears about a review decision on submitted work (task_returned,
 * task_approved), and the assignees of tasks that no longer wait hear they can start
 * (task_unblocked). Runs in the background; never fails the move.
 */
function notifyAfterMove(
  row: TaskRow,
  to: string,
  reason: string | null,
  commentCount: number,
  unblocked: readonly { task_id: string; assignee: { id: string } | null }[],
) {
  if (row.status === 'submitted' && row.assignee_id) {
    if (to === 'returned') {
      notificationService.notifyTaskReturned({
        taskId: row.id,
        assigneeId: row.assignee_id,
        reason: reason ?? '',
        commentCount,
      });
    } else if (to === 'approved') {
      notificationService.notifyTaskApproved({ taskId: row.id, assigneeId: row.assignee_id });
    }
  }
  for (const task of unblocked) {
    if (task.assignee) {
      notificationService.notifyTaskUnblocked({
        taskId: task.task_id,
        assigneeId: task.assignee.id,
      });
    }
  }
}

/* ------------------------------------------------------------------------- */
/* Service                                                                   */
/* ------------------------------------------------------------------------- */

export const adminTasksService = {
  async list(user: AuthUser, scope: Scope, query: ListTasksQuery, url: string) {
    const due = dayRange(query.due_from, query.due_to);
    const contains = query.q ? { contains: query.q, mode: 'insensitive' as const } : undefined;
    const where: Prisma.tasksWhereInput = {
      AND: [
        staffTaskWhere(user, scope),
        ...(query.status ? [{ status: { in: query.status } }] : []),
        ...(query.task_type ? [{ task_type: query.task_type }] : []),
        ...(query.assignee
          ? [{ assignee_id: query.assignee === 'none' ? null : query.assignee }]
          : []),
        ...(query.request ? [{ service_request_id: query.request }] : []),
        ...(query.project ? [{ service_requests: { project_id: query.project } }] : []),
        ...(query.service ? [{ service_requests: { services: { code: query.service } } }] : []),
        ...(query.overdue ? [{ due_at: { lt: new Date() }, status: { in: OPEN_WORK } }] : []),
        ...(due ? [{ due_at: due }] : []),
        ...(query.language_source
          ? [
              {
                service_requests: {
                  languages_service_requests_source_language_idTolanguages: {
                    code: query.language_source,
                  },
                },
              },
            ]
          : []),
        ...(query.language_target
          ? [
              {
                service_requests: {
                  languages_service_requests_target_language_idTolanguages: {
                    code: query.language_target,
                  },
                },
              },
            ]
          : []),
        ...(query.priority ? [{ service_requests: { priority: query.priority } }] : []),
        ...(contains
          ? [
              {
                OR: [
                  { reference: contains },
                  { service_requests: { reference: contains } },
                  { users: { full_name: contains } },
                ],
              },
            ]
          : []),
      ],
    };
    // The review queue (status=submitted alone) is oldest submission first by default.
    const reviewQueue = query.status?.length === 1 && query.status[0] === 'submitted';
    const sort = query.sort ?? parseSort(reviewQueue ? 'submitted_at' : '-created_at', TASK_SORTS);
    // Tasks never submitted (or without a deadline) last.
    const orderBy = orderByArgs<Prisma.tasksOrderByWithRelationInput>(sort).map(
      (o): Prisma.tasksOrderByWithRelationInput => {
        for (const field of ['due_at', 'submitted_at'] as const) {
          const direction = o[field];
          if (direction === 'asc' || direction === 'desc') {
            return { [field]: { sort: direction, nulls: 'last' } };
          }
        }
        return o;
      },
    );
    const { rows, count } = await repo.list({ where, orderBy, ...pageArgs(query) });
    return buildPage(await withBlocks(rows), count, query, url);
  },

  async get(user: AuthUser, scope: Scope, taskId: string) {
    const row = await repo.findDetail(taskId, staffTaskWhere(user, scope));
    if (!row) throw new NotFoundError('Task not found');
    const [history, siblings, waitForStaffSteps, rounds] = await Promise.all([
      repo.statusHistory(row.id),
      repo.siblings(row.service_request_id),
      settingsService.waitForStaffSteps(),
      roundsOf([row.id]),
    ]);
    return toTaskDetail(row, {
      history,
      siblings,
      waitForStaffSteps,
      round: rounds.get(row.id) ?? 0,
    });
  },

  /**
   * GET /admin/tasks/{id}/work: the work of the task's current submission, read only, for
   * reviewers (tasks:view or quality:review, each within its scope). Transcript segments for
   * transcribe and proofread tasks of transcription orders (and transcribe of subtitling);
   * subtitle cues, with the source text when the subtitles are a translation, for subtitle
   * timing, proofread and translate tasks of subtitling orders. Also the previous submission
   * (from the snapshot stored at that submit), the automatic checks (limits from settings
   * quality.checks.*), the review decisions so far and the media file to play (through
   * GET /files/{id}/stream and /waveform, which reviewers may read while the task is
   * submitted). While the linguist reworks a returned task (in progress again) the last
   * submission is read from its snapshot with editing_in_progress true. 409 WORK_NOT_SUBMITTED
   * before the first submission; 409 NO_REVIEWABLE_WORK for tasks without editor content.
   */
  async work(user: AuthUser, taskId: string) {
    let row: TaskDetailRow | null = null;
    for (const permission of ['tasks:view', 'quality:review']) {
      const scope = effectiveScope(user, permission);
      if (scope) row = await repo.findDetail(taskId, staffTaskWhere(user, scope));
      if (row) break;
    }
    if (!row) throw new NotFoundError('Task not found');
    const kind = workKind(row.task_type, row.service_requests.services.code);
    if (!kind) {
      throw new AppError(
        409,
        'NO_REVIEWABLE_WORK',
        'This task has no transcript or subtitles to review',
        { task_type: row.task_type, service: row.service_requests.services.code },
      );
    }
    const times = await taskReviewService.submissionTimes(row.id);
    const round = times.length;
    // Reworking a returned task (started again): the last submission stays readable from its
    // snapshot, flagged editing_in_progress, until the next submit.
    const reworking = row.status === 'in_progress' && round > 0;
    const notSubmitted = () =>
      new AppError(
        409,
        'WORK_NOT_SUBMITTED',
        row.status === 'queued' || row.status === 'cancelled'
          ? 'The linguist has not submitted this work yet'
          : 'The work is not submitted: the linguist is still working on it',
        { status: row.status, reviewable_in: [...REVIEWABLE] },
      );
    if (!REVIEWABLE.has(row.status) && !reworking) throw notSubmitted();
    const request = row.service_requests;
    const [live, reviews, limits, task] = await Promise.all([
      // Never the live work while it is being edited: only the snapshot of the last submit.
      reworking
        ? null
        : submissionContent({ kind, requestId: request.id, fileId: request.file_id }),
      taskReviewService.reviews(row.id),
      settingsService.qualityCheckLimits(),
      oneTask(row),
    ]);
    const [snapshot, previous] = await Promise.all([
      readSubmissionSnapshot(row.id, round),
      readSubmissionSnapshot(row.id, round - 1),
    ]);
    // Once decided, later steps may edit the same transcript or track: show what was submitted.
    const stored = row.status === 'submitted' ? null : snapshot;
    if (reworking && !stored) throw notSubmitted();
    const current = stored ?? live;
    if (!current) {
      throw new AppError(
        409,
        'WORK_NOT_FOUND',
        'No transcript or subtitles were saved for this task',
      );
    }
    const items: CheckItem[] = current.segments ?? current.cues ?? [];
    const file = request.files;
    const mediaMs =
      file?.duration_seconds == null ? null : Math.round(Number(file.duration_seconds) * 1000);
    // The warnings the linguist saw at this submit (stored with it), else computed now.
    const warnings = snapshot?.warnings ?? computeSubmissionWarnings(current, limits, mediaMs);
    return {
      task,
      kind,
      round,
      version: current.version,
      submitted_at: times[round - 1] ?? row.submitted_at,
      // true while the linguist may be changing the work (returned or started again): what is
      // shown is the last submission, not the work in progress.
      editing_in_progress: row.status === 'returned' || reworking,
      media: file
        ? {
            file_id: file.id,
            name: file.original_name,
            mime_type: file.mime_type,
            duration_ms:
              file.duration_seconds === null
                ? null
                : Math.round(Number(file.duration_seconds) * 1000),
            stream_path: `/files/${file.id}/stream`,
            waveform_path: `/files/${file.id}/waveform`,
          }
        : null,
      transcript: current.transcript,
      track: current.track,
      segments: current.segments,
      cues: current.cues,
      previous_submission: previous
        ? {
            round: previous.round,
            submitted_at: previous.submitted_at,
            version: previous.version,
            segments: previous.segments,
            cues: previous.cues,
          }
        : null,
      checks: reviewChecks(kind, items, limits),
      // Since Prompt B7: the editor's check warnings of this submission (code, message, seq,
      // cue_id or segment_id, limit, value). source "submission": as stored at the submit;
      // "computed": from the work shown, with the current limits (older submissions).
      warnings,
      warnings_source: snapshot?.warnings ? 'submission' : 'computed',
      reviews: reviews.map((r) => ({
        id: r.id,
        round: r.round,
        decision: r.decision,
        reason: r.reason,
        comments: r.comments,
        reviewer: r.reviewer,
        decided_at: r.decided_at,
      })),
    };
  },

  /**
   * Creates the service's pipeline of tasks for a queued (or in-progress) request that has
   * no tasks yet (cancelled ones do not count). All start "queued" and unassigned.
   */
  async generate(user: AuthUser, scope: Scope, requestId: string, context: AuditContext) {
    const request = await loadRequest(user, scope, requestId);
    if (!GENERATE_FROM.has(request.status)) throw notReady(request, GENERATE_FROM);
    const pipeline = await pipelineFor(request.services.code);
    const dueDates = spreadDueDates(pipeline.length, request.due_at);

    const tasks = await repo.transaction(async (tx) => {
      await repo.lockRequest(tx, request.id);
      const existing = await repo.openTaskCount(tx, request.id);
      if (existing > 0) {
        throw new AppError(409, 'TASKS_EXIST', 'This request already has tasks', {
          open_tasks: existing,
        });
      }
      const created: TaskRow[] = [];
      for (const [i, step] of pipeline.entries()) {
        created.push(
          await repo.create(tx, {
            service_request_id: request.id,
            task_type: step.task_type,
            sequence: step.sequence,
            status: 'queued',
            instructions: step.instructions,
            due_at: dueDates[i],
            currency: request.currency,
            pay_unit: step.staff_only ? null : request.unit,
          }),
        );
      }
      await auditService.log({
        action: 'task.generate',
        entityType: 'service_request',
        entityId: request.id,
        before: { tasks: [] },
        after: {
          tasks: created.map((t) => ({ id: t.id, task_type: t.task_type, sequence: t.sequence })),
        },
        context,
        tx,
      });
      return created;
    });
    return { results: await withBlocks(tasks) };
  },

  /** One extra task; sequence defaults to after the last task of the request. */
  async add(
    user: AuthUser,
    scope: Scope,
    requestId: string,
    body: AddTaskBody,
    context: AuditContext,
  ) {
    const request = await loadRequest(user, scope, requestId);
    if (!ADD_TO.has(request.status)) throw notReady(request, ADD_TO);
    const task = await repo.transaction(async (tx) => {
      await repo.lockRequest(tx, request.id);
      const sequence = body.sequence ?? (await repo.lastSequence(tx, request.id)) + 1;
      const created = await repo.create(tx, {
        service_request_id: request.id,
        task_type: body.task_type,
        sequence,
        status: 'queued',
        instructions: body.instructions ?? null,
        due_at: body.due_at ?? null,
        currency: request.currency,
        pay_unit: isStaffTaskType(body.task_type) ? null : request.unit,
      });
      await auditService.log({
        action: 'task.create',
        entityType: 'task',
        entityId: created.id,
        before: null,
        after: auditFields(created),
        context,
        tx,
      });
      return created;
    });
    return oneTask(task);
  },

  /** Deadline, instructions and pay, while the task is queued, in progress or returned. */
  async update(
    user: AuthUser,
    scope: Scope,
    taskId: string,
    body: PatchTaskBody,
    context: AuditContext,
  ) {
    const row = await loadTask(user, scope, taskId);
    if (!EDITABLE.has(row.status)) {
      throw new AppError(
        409,
        'TASK_NOT_EDITABLE',
        `The task cannot be edited while it is "${row.status}"`,
        { status: row.status, editable_in: [...EDITABLE] },
      );
    }
    const data: Prisma.tasksUncheckedUpdateInput = {
      ...(body.due_at !== undefined && { due_at: body.due_at }),
      ...(body.instructions !== undefined && { instructions: body.instructions }),
      ...(body.pay_unit !== undefined && { pay_unit: body.pay_unit }),
      ...(body.currency !== undefined && { currency: body.currency }),
      ...(body.pay_rate !== undefined && {
        pay_rate: body.pay_rate,
        pay_amount: payAmount(body.pay_rate, row.service_requests.quantity),
      }),
    };
    const updated = await repo.transaction(async (tx) => {
      const after = await repo.update(tx, row.id, data);
      await auditService.log({
        action: 'task.update',
        entityType: 'task',
        entityId: row.id,
        before: auditFields(row),
        after: auditFields(after),
        context,
        tx,
      });
      return after;
    });
    return oneTask(updated);
  },

  /**
   * Assigns (or, with `reassign`, gives to someone else) after checkAssignee. Reassigning a
   * task that is in progress or submitted puts it back to "queued" (status history). The new
   * assignee is notified (task_assigned); on reassignment the previous one too
   * (task_unassigned).
   */
  async assign(
    user: AuthUser,
    scope: Scope,
    taskId: string,
    body: AssignTaskBody,
    context: AuditContext,
    options: { reassign: boolean },
  ) {
    const row = await loadTask(user, scope, taskId);
    if (CLOSED.has(row.status)) {
      throw new AppError(409, 'TASK_CLOSED', `The task is "${row.status}"`, { status: row.status });
    }
    if (!options.reassign && row.assignee_id) {
      throw new AppError(
        409,
        'TASK_ALREADY_ASSIGNED',
        'The task is already assigned; use POST /admin/tasks/{id}/reassign with a reason',
        { assignee_id: row.assignee_id },
      );
    }
    if (options.reassign && !row.assignee_id) {
      throw new AppError(409, 'TASK_NOT_ASSIGNED', 'The task is not assigned; use assign');
    }
    if (row.assignee_id === body.assignee_id) {
      throw new ConflictError('The task is already assigned to this person');
    }
    const request = await repo.findRequestById(row.service_request_id);
    const check = await checkAssignee(row, request, body.assignee_id);

    const data: Prisma.tasksUncheckedUpdateInput = {
      assignee_id: body.assignee_id,
      assigned_at: new Date(),
    };
    if (!check.staffTask) {
      if (check.rate !== null) {
        Object.assign(data, {
          pay_rate: check.rate,
          pay_amount: payAmount(check.rate, request.quantity),
          pay_unit: row.pay_unit ?? request.unit,
          currency: PAY_SETTING_CURRENCY,
        });
      } else if (row.pay_rate === null) {
        check.warnings.push(noPayRate(row.id, request.services.code, 'Assigned.'));
      }
    }
    const requeue = options.reassign && REQUEUE_ON_REASSIGN.has(row.status);

    const updated = await repo.transaction(async (tx) => {
      if (requeue) {
        if (!canTransitionTask(row.status, 'queued', 'system')) {
          throw new AppError(409, 'INVALID_STATUS_TRANSITION', 'Cannot requeue this task');
        }
        const changed = await repo.updateIfStatus(tx, row.id, row.status, {
          status: 'queued',
          started_at: null,
          submitted_at: null,
        });
        if (changed === 0) {
          throw new ConflictError('The task was changed by someone else; reload and try again');
        }
        await recordStatusHistory(tx, 'task', row.id, row.status, 'queued', user.id, body.reason);
      }
      const after = await repo.update(tx, row.id, data);
      await auditService.log({
        action: options.reassign ? 'task.reassign' : 'task.assign',
        entityType: 'task',
        entityId: row.id,
        before: auditFields(row),
        after: { ...auditFields(after), ...(body.reason && { reason: body.reason }) },
        context,
        tx,
      });
      return after;
    });

    notificationService.notifyTaskAssigned({
      taskId: row.id,
      assigneeId: body.assignee_id,
      assignedById: user.id,
    });
    if (options.reassign && row.assignee_id) {
      notificationService.notifyTaskUnassigned({
        taskId: row.id,
        previousAssigneeId: row.assignee_id,
      });
    }
    return { ...(await oneTask(updated)), warnings: check.warnings };
  },

  /**
   * Staff moves: queued -> cancelled, submitted -> approved or returned (reason needed);
   * staff steps (intake_check, qa_review, deliver) are completed with "approved" from queued
   * or in progress, and intake_check or deliver can be "skipped" with a reason (recorded as
   * approved; history and audit say skipped). Who may do it, each within the scope of the
   * permission used:
   *  - tasks:edit: every move;
   *  - quality:review: only approved or returned, and only for a submitted task (a review
   *    decision);
   *  - tasks:work: only completing (approved) a staff step assigned to the caller.
   * Returning may carry line comments on segments or cues of the submitted work. Decisions on
   * submitted work are stored as review records (quality_reviews).
   */
  async changeStatus(user: AuthUser, taskId: string, body: TaskStatusBody, context: AuditContext) {
    // Each permission reaches only its own scope (the route only checks one of them is held).
    const inScope = async (permission: string) => {
      const scope = effectiveScope(user, permission);
      return scope ? repo.findInScope(taskId, staffTaskWhere(user, scope)) : null;
    };
    const isDecision = body.to === 'approved' || body.to === 'returned';
    let row = await inScope('tasks:edit');
    if (!row) {
      const reviewRow = isDecision ? await inScope('quality:review') : null;
      const workRow = await inScope('tasks:work');
      const seen = reviewRow ?? workRow ?? (await inScope('quality:review'));
      if (!seen) throw new NotFoundError('Task not found');
      if (reviewRow?.status === 'submitted') {
        row = reviewRow;
      } else if (
        workRow &&
        body.to === 'approved' &&
        isStaffTaskType(workRow.task_type) &&
        workRow.assignee_id === user.id
      ) {
        row = workRow;
      } else {
        throw new AppError(
          403,
          'PERMISSION_DENIED',
          'You need the "tasks:edit" permission to do this. With quality:review you can only approve or return a submitted task; with tasks:work you can only complete a staff step assigned to you.',
          {
            permission: 'tasks:edit',
            any_of: ['tasks:edit', 'quality:review', 'tasks:work'],
            status: seen.status,
          },
        );
      }
    }
    if (body.to === 'skipped') {
      if (!SKIPPABLE.has(row.task_type)) {
        throw new AppError(
          409,
          'SKIP_NOT_ALLOWED',
          isStaffTaskType(row.task_type)
            ? 'The quality review cannot be skipped; complete it or reassign it'
            : 'Only a staff step (intake check or delivery) can be skipped',
          { task_type: row.task_type, skippable: [...SKIPPABLE] },
        );
      }
      return this.move(user, row, 'approved', `Skipped: ${body.reason}`, context, { skip: true });
    }
    const comments = body.to === 'returned' ? (body.comments ?? []) : [];
    if (comments.length) await checkCommentTargets(row, comments);
    return this.move(user, row, body.to, body.reason ?? null, context, { comments });
  },

  /** DELETE: cancels a task that has not started (soft; status history keeps the reason). */
  async cancel(
    user: AuthUser,
    scope: Scope,
    taskId: string,
    reason: string | undefined,
    context: AuditContext,
  ) {
    const row = await loadTask(user, scope, taskId);
    if (row.status !== 'queued' || row.started_at) {
      throw new AppError(
        409,
        'TASK_ALREADY_STARTED',
        'Only a task that has not started can be cancelled',
        { status: row.status },
      );
    }
    return this.move(user, row, 'cancelled', reason ?? 'Cancelled by staff', context);
  },

  /**
   * The move itself. Answers the task with `unblocked` (the queued tasks of the request that
   * waited for an earlier step before and no longer do) and `warnings` (NO_PAY_RATE when a
   * linguist task without a rate is approved: allowed, the payout waits for the rate).
   */
  async move(
    user: AuthUser,
    row: TaskRow,
    to: 'approved' | 'returned' | 'cancelled',
    reason: string | null,
    context: AuditContext,
    options: { skip?: boolean; comments?: ReviewComment[] } = {},
  ) {
    if (!canTransitionTask(row.status, to, 'staff', row.task_type)) {
      throw new AppError(
        409,
        'INVALID_STATUS_TRANSITION',
        `Cannot change the task from "${row.status}" to "${options.skip ? 'skipped' : to}"`,
        { entity: 'task', from: row.status, to: options.skip ? 'skipped' : to },
      );
    }
    const waitForStaffSteps = await settingsService.waitForStaffSteps();
    const { updated, before, after } = await repo.transaction(async (tx) => {
      const siblingsBefore = await repo.siblings(row.service_request_id, tx);
      const changed = await repo.updateIfStatus(tx, row.id, row.status, {
        status: to,
        ...(to === 'approved' && { approved_at: new Date() }),
      });
      if (changed === 0) {
        throw new ConflictError('The task was changed by someone else; reload and try again');
      }
      await recordStatusHistory(tx, 'task', row.id, row.status, to, user.id, reason);
      // A decision on submitted work: the review record of this round.
      let review: { round: number; comments: number } | null = null;
      if (row.status === 'submitted' && (to === 'approved' || to === 'returned')) {
        const round = (await taskReviewService.submissionCounts([row.id], tx)).get(row.id) ?? 0;
        const comments = options.comments ?? [];
        await taskReviewService.createReview(tx, {
          taskId: row.id,
          reviewerId: user.id,
          decision: to,
          comments: encodeReview({ round, reason, comments }),
          round,
          lineComments: comments as unknown as Prisma.InputJsonValue,
        });
        review = { round, comments: comments.length };
      }
      const changedRow = await repo.findInScope(row.id, {}, tx);
      await auditService.log({
        action: options.skip
          ? 'task.skip'
          : to === 'cancelled'
            ? 'task.cancel'
            : 'task.status_change',
        entityType: 'task',
        entityId: row.id,
        before: { status: row.status },
        after: {
          status: to,
          ...(options.skip && { skipped: true }),
          ...(reason && { reason }),
          ...(review && { review_round: review.round, line_comments: review.comments }),
        },
        context,
        tx,
      });
      return {
        updated: changedRow!,
        before: siblingsBefore,
        after: await repo.siblings(row.service_request_id, tx),
      };
    });
    // TODO(deliver step): when a qa_review task is approved and every earlier task is
    // approved, the request is ready for delivery. The request status is left alone here.
    const wasBlocked = blockedIds(before, waitForStaffSteps);
    const stillBlocked = blockedIds(after, waitForStaffSteps);
    const unblocked = after
      .filter((t) => t.status === 'queued' && wasBlocked.has(t.id) && !stillBlocked.has(t.id))
      .map((t) => ({
        task_id: t.id,
        task_number: t.reference,
        title: taskTitle(t.task_type),
        task_type: t.task_type,
        status: t.status,
        assignee: t.users,
      }));
    notifyAfterMove(row, to, reason, options.comments?.length ?? 0, unblocked);
    const warnings: Warning[] =
      to === 'approved' && !isStaffTaskType(row.task_type) && updated.pay_rate === null
        ? [noPayRate(row.id, updated.service_requests.services.code, 'Approved.')]
        : [];
    return { ...(await oneTask(updated)), unblocked, warnings };
  },
};
