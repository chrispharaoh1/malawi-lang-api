import type { Prisma } from '@prisma/client';
import { AppError, ConflictError, NotFoundError } from '../../common/errors.js';
import { todayIso } from '../../common/dates.js';
import { formatMoney } from '../../common/money.js';
import { buildPage, pageArgs } from '../../common/pagination.js';
import type { AuthUser } from '../../common/types.js';
import { usesTranscriptEditor } from '../../config/transcripts.js';
import { auditService, type AuditContext } from '../../services/audit.service.js';
import { notificationService } from '../../services/notification.service.js';
import { settingsService } from '../../services/settings.service.js';
import {
  linguistReviews,
  saveSubmissionSnapshot,
  type SubmissionWarning,
  workKind,
  type LinguistReview,
} from '../../services/task-review.service.js';
import {
  canTransitionTask,
  changeStatus,
  isTaskReady,
  recordStatusHistory,
  taskBlockers,
} from '../../services/status-machine.js';
import { blockState, byRequest, type BlockState } from '../../services/task-blocking.js';
import type { Language } from '../../middleware/language.js';
import { filesService } from '../files/files.service.js';
import { formatQuantity, formatUnitPrice } from '../invoices/invoices.mapper.js';
import { checkTrack } from './subtitle-checks.js';
import { hasSubtitles, subtitlesService } from './subtitles.service.js';
import { submitChecks } from './transcript-checks.js';
import { transcriptsService } from './transcripts.service.js';
import {
  OPEN_WORK_STATUSES,
  type ListWorkTasksQuery,
  type PatchProfileBody,
  type WorkTaskSort,
} from './work.schema.js';
import {
  ownTasksWhere,
  workRepository as repo,
  type ProfileRow,
  type WorkTaskRow,
} from './work.repository.js';

/** The request statuses in which a linguist may start work. */
const WORKABLE_REQUEST_STATUSES = ['queued', 'in_progress', 'quality_review', 'revision_requested'];
const DAY_MS = 24 * 60 * 60 * 1000;

/** Start and end of today in Malawi (UTC+2, no daylight saving). */
function malawiToday(now = new Date()): { start: Date; end: Date } {
  const start = new Date(`${todayIso(now)}T00:00:00+02:00`);
  return { start, end: new Date(start.getTime() + DAY_MS) };
}

const languageOf = (l: { code: string; name: string } | null) => l;

/** No submission and no decision yet (tasks whose review block was not loaded). */
const NO_REVIEW: LinguistReview = {
  round: 0,
  status: 'not_submitted',
  last_decision: null,
  decision_round: null,
  reason: null,
  comments: [],
  decided_at: null,
  decided_by: null,
};

function toWorkTask(row: WorkTaskRow, block: BlockState, review: LinguistReview = NO_REVIEW) {
  const request = row.service_requests;
  return {
    id: row.id,
    reference: row.reference,
    task_type: row.task_type,
    sequence: row.sequence,
    status: row.status,
    ...block,
    due_at: row.due_at,
    is_overdue:
      row.due_at !== null &&
      row.due_at < new Date() &&
      (OPEN_WORK_STATUSES as readonly string[]).includes(row.status),
    assigned_at: row.assigned_at,
    started_at: row.started_at,
    submitted_at: row.submitted_at,
    approved_at: row.approved_at,
    /**
     * The review of the work: the round (submissions so far), its state, and the last
     * decision with its reason and line comments. The reviewer is never named.
     */
    review,
    pay: {
      unit: row.pay_unit,
      rate: row.pay_rate === null ? null : formatUnitPrice(row.pay_rate),
      amount: row.pay_amount === null ? null : formatMoney(row.pay_amount),
      currency: row.currency,
    },
    request: {
      id: request.id,
      reference: request.reference,
      status: request.status,
      priority: request.priority,
      service: request.services,
      quantity: formatQuantity(request.quantity),
      unit: request.unit,
      source_language: languageOf(request.languages_service_requests_source_language_idTolanguages),
      target_language: languageOf(request.languages_service_requests_target_language_idTolanguages),
    },
    project: {
      id: request.projects.id,
      reference: request.projects.reference,
      title: request.projects.title,
      is_confidential: request.projects.is_confidential,
    },
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

type Sibling = Awaited<ReturnType<typeof repo.siblings>>[number];

/**
 * toWorkTask for several rows, with blocked / blocked_by / unblock_hint ("Waiting for:
 * Intake check (staff)"), following the setting tasks.wait_for_staff_steps.
 */
async function withBlocks(rows: readonly WorkTaskRow[], language: Language = 'en') {
  const [siblings, waitForStaffSteps, reviews] = await Promise.all([
    repo.siblingsOf(rows.map((r) => r.service_requests.id)),
    settingsService.waitForStaffSteps(),
    linguistReviews(rows),
  ]);
  const grouped = byRequest(siblings);
  return rows.map((row) =>
    toWorkTask(
      row,
      blockState(row, grouped.get(row.service_requests.id) ?? [], {
        waitForStaffSteps,
        audience: 'linguist',
        language,
      }),
      reviews.get(row.id),
    ),
  );
}

const oneTask = async (row: WorkTaskRow, language: Language = 'en') =>
  (await withBlocks([row], language))[0];

/** Earlier steps not finished yet (staff steps left out when the setting says so). */
function readiness(row: WorkTaskRow, siblings: readonly Sibling[], waitForStaffSteps: boolean) {
  const waiting = taskBlockers(row, siblings, { waitForStaffSteps });
  return {
    ready: isTaskReady({ id: row.id, sequence: row.sequence }, siblings, { waitForStaffSteps }),
    waiting_for: waiting.map((t) => ({
      reference: t.reference,
      task_type: t.task_type,
      status: t.status,
    })),
  };
}

function fileSummary(file: WorkTaskRow['service_requests']['files']) {
  if (!file) return null;
  return {
    id: file.id,
    name: file.original_name,
    mime_type: file.mime_type,
    size_bytes: Number(file.size_bytes),
    duration_seconds: file.duration_seconds === null ? null : Number(file.duration_seconds),
    upload_status: file.upload_status,
  };
}

function toProfile(row: ProfileRow) {
  return {
    user: row.users,
    bio: row.bio,
    tier: row.tier,
    availability: row.availability,
    // No score until work has been reviewed.
    quality_score: row.tasks_completed > 0 ? row.quality_score.toFixed(2) : null,
    on_time_rate: row.tasks_completed > 0 ? row.on_time_rate.toFixed(2) : null,
    tasks_completed: row.tasks_completed,
    nda_signed: row.nda_signed_at !== null,
    joined_at: row.joined_at.toISOString().slice(0, 10),
    skills: row.linguist_skills.map((s) => ({
      service: s.services,
      language: s.languages,
      level: s.level,
    })),
    updated_at: row.updated_at,
  };
}

async function loadOwn(user: AuthUser, taskId: string): Promise<WorkTaskRow> {
  const row = await repo.findOwn(user.id, taskId);
  // Someone else's task, a staff step or a cancelled task: 404 so it cannot be discovered.
  if (!row) throw new NotFoundError('Task not found');
  return row;
}

function invalidMove(row: { status: string }, to: string): AppError {
  return new AppError(
    409,
    'INVALID_STATUS_TRANSITION',
    `Cannot change the task from "${row.status}" to "${to}"`,
    {
      entity: 'task',
      from: row.status,
      to,
    },
  );
}

/** Transcribe and proofread tasks of transcription and subtitling orders have a transcript. */
export const hasTranscript = (row: {
  task_type: string;
  service_requests: { services: { code: string } };
}) => usesTranscriptEditor(row.task_type, row.service_requests.services.code);
/** The automatic transcript checks run when a transcribe task is submitted. */
const usesTranscript = (row: WorkTaskRow) => row.task_type === 'transcribe' && hasTranscript(row);

/**
 * ORDER BY of the task list: newest assigned first by default; tasks without a deadline (or
 * never assigned) last; id breaks ties so pages never repeat or skip a task.
 */
function workTaskOrder(sort: WorkTaskSort): Prisma.tasksOrderByWithRelationInput[] {
  switch (sort) {
    case 'assigned_at_desc':
      return [{ assigned_at: { sort: 'desc', nulls: 'last' } }, { id: 'desc' }];
    case 'due_at_asc':
    case 'due_at':
      return [
        { due_at: { sort: 'asc', nulls: 'last' } },
        { assigned_at: { sort: 'desc', nulls: 'last' } },
        { id: 'desc' },
      ];
    case '-due_at':
      return [{ due_at: { sort: 'desc', nulls: 'last' } }, { id: 'asc' }];
    case 'created_at':
      return [{ created_at: 'asc' }, { id: 'asc' }];
    case '-created_at':
      return [{ created_at: 'desc' }, { id: 'asc' }];
  }
}

export const workService = {
  async dashboard(user: AuthUser) {
    const own = ownTasksWhere(user.id);
    const open: Prisma.tasksWhereInput = {
      AND: [own, { status: { in: [...OPEN_WORK_STATUSES] } }],
    };
    const now = new Date();
    const today = malawiToday(now);
    const [openTasks, dueToday, overdue, awaitingReview, returned, next, profile] =
      await Promise.all([
        repo.count(open),
        repo.count({ AND: [open, { due_at: { gte: today.start, lt: today.end } }] }),
        repo.count({ AND: [open, { due_at: { lt: now } }] }),
        repo.count({ AND: [own, { status: 'submitted' }] }),
        repo.count({ AND: [own, { status: 'returned' }] }),
        repo.nextTasks(open, 5),
        repo.findProfile(user.id),
      ]);
    return {
      open_tasks: openTasks,
      due_today: dueToday,
      overdue,
      awaiting_review: awaitingReview,
      returned,
      next_tasks: await withBlocks(next),
      // TODO(phase-2): earnings from task pay and payouts (GET /work/earnings/summary).
      earnings: { this_month: '0.00', pending: '0.00', currency: 'MWK', available: false },
      quality_score:
        profile && profile.tasks_completed > 0 ? profile.quality_score.toFixed(2) : null,
      availability: profile?.availability ?? null,
    };
  },

  async list(user: AuthUser, query: ListWorkTasksQuery, url: string, language: Language = 'en') {
    const now = new Date();
    const today = malawiToday(now);
    const due: Prisma.tasksWhereInput | null =
      query.due === 'today'
        ? { due_at: { gte: today.start, lt: today.end } }
        : query.due === 'overdue'
          ? { due_at: { lt: now }, status: { in: [...OPEN_WORK_STATUSES] } }
          : query.due === 'week'
            ? { due_at: { gte: now, lt: new Date(now.getTime() + 7 * DAY_MS) } }
            : null;
    const contains = query.q ? { contains: query.q, mode: 'insensitive' as const } : undefined;
    const where: Prisma.tasksWhereInput = {
      AND: [
        ownTasksWhere(user.id),
        ...(query.status ? [{ status: { in: query.status } }] : []),
        ...(query.service ? [{ service_requests: { services: { code: query.service } } }] : []),
        ...(due ? [due] : []),
        ...(contains
          ? [
              {
                OR: [
                  { reference: contains },
                  { service_requests: { reference: contains } },
                  { service_requests: { projects: { title: contains } } },
                ],
              },
            ]
          : []),
      ],
    };
    const orderBy = workTaskOrder(query.sort);
    const { rows, count } = await repo.list({ where, orderBy, ...pageArgs(query) });
    return buildPage(await withBlocks(rows, language), count, query, url);
  },

  async get(user: AuthUser, taskId: string, language: Language = 'en') {
    const row = await loadOwn(user, taskId);
    const [siblings, waitForStaffSteps, reviews] = await Promise.all([
      repo.siblings(row.service_requests.id),
      settingsService.waitForStaffSteps(),
      linguistReviews([row]),
    ]);
    const request = row.service_requests;
    return {
      ...toWorkTask(
        row,
        blockState(row, siblings, { waitForStaffSteps, audience: 'linguist', language }),
        reviews.get(row.id),
      ),
      instructions: row.instructions,
      brief: {
        instructions: row.instructions,
        client_notes: request.client_notes,
        options: request.options,
      },
      files: request.files ? [fileSummary(request.files)] : [],
      deadline: { task_due_at: row.due_at, request_due_at: request.due_at },
      readiness: readiness(row, siblings, waitForStaffSteps),
      has_transcript: hasTranscript(row),
      has_subtitles: hasSubtitles(row),
    };
  },

  /**
   * Starts (or restarts a returned) task. The first start of a request moves the request,
   * and the project if it is still queued, to in_progress (system change) and tells the client.
   */
  async start(user: AuthUser, taskId: string, context: AuditContext) {
    const row = await loadOwn(user, taskId);
    if (!canTransitionTask(row.status, 'in_progress', 'linguist')) {
      throw invalidMove(row, 'in_progress');
    }
    const request = row.service_requests;
    const waitForStaffSteps = await settingsService.waitForStaffSteps();
    const result = await repo.transaction(async (tx) => {
      const locked = await repo.lockRequest(tx, request.id);
      if (!WORKABLE_REQUEST_STATUSES.includes(locked.status)) {
        throw new AppError(409, 'REQUEST_NOT_ACTIVE', 'Work on this order is paused or closed', {
          request_status: locked.status,
        });
      }
      const siblings = await repo.siblings(request.id, tx);
      const ready = readiness(row, siblings, waitForStaffSteps);
      if (!ready.ready) {
        const state = blockState(row, siblings, { waitForStaffSteps, audience: 'linguist' });
        // TASK_BLOCKED, as for editing; details.legacy_code keeps the earlier code
        // (TASK_NOT_READY) for callers written before Prompt B6.
        throw new AppError(
          409,
          'TASK_BLOCKED',
          'Earlier steps of this order must be approved before you can start',
          {
            legacy_code: 'TASK_NOT_READY',
            task_id: row.id,
            waiting_for: ready.waiting_for,
            blocked_by: state.blocked_by,
            unblock_hint: state.unblock_hint,
          },
        );
      }
      const now = new Date();
      const changed = await repo.updateIfStatus(tx, row.id, row.status, {
        status: 'in_progress',
        // A returned task keeps the time it was first started.
        ...(row.started_at === null && { started_at: now }),
      });
      if (changed === 0) {
        throw new ConflictError('The task was changed by someone else; reload and try again');
      }
      await recordStatusHistory(tx, 'task', row.id, row.status, 'in_progress', user.id);

      const firstStart = locked.status === 'queued';
      if (firstStart) {
        const reason = `Work started (${row.reference})`;
        await changeStatus(tx, 'service_request', request.id, 'in_progress', {
          actor: 'system',
          actorId: user.id,
          reason,
          expectedFrom: 'queued',
        });
        if ((await repo.projectStatus(tx, locked.project_id)) === 'queued') {
          await changeStatus(tx, 'project', locked.project_id, 'in_progress', {
            actor: 'system',
            actorId: user.id,
            reason,
            expectedFrom: 'queued',
          });
        }
      }
      await auditService.log({
        action: 'task.start',
        entityType: 'task',
        entityId: row.id,
        before: { status: row.status },
        after: {
          status: 'in_progress',
          ...(firstStart && { request_status: 'in_progress', first_start: true }),
        },
        context,
        tx,
      });
      return { firstStart, updated: (await repo.findOwn(user.id, row.id, tx))! };
    });
    if (result.firstStart) notificationService.notifyWorkStarted({ requestId: request.id });
    return oneTask(result.updated);
  },

  /**
   * Submits for review after the automatic checks (transcript checks for transcribe tasks,
   * subtitle checks for subtitle_timing tasks). Since Prompt B7 the checks are warnings: the
   * submit goes ahead, answers them in `warnings` and stores them with the submission
   * snapshot, so the reviewer (GET /admin/tasks/{id}/work) sees the same list. Only rules the
   * setting quality.checks.block_submit lists (none by default), and work with nothing in it
   * (NO_SUBTITLES, NO_TRANSCRIPT, NO_SEGMENTS), give 422 SUBMIT_CHECKS_FAILED.
   */
  async submit(user: AuthUser, taskId: string, context: AuditContext) {
    const row = await loadOwn(user, taskId);
    if (!canTransitionTask(row.status, 'submitted', 'linguist')) {
      throw invalidMove(row, 'submitted');
    }
    let warnings: SubmissionWarning[] = [];
    const refuse = (
      result: { errors: unknown[]; warnings: unknown[] },
      blocking: ReadonlySet<string>,
    ) =>
      new AppError(422, 'SUBMIT_CHECKS_FAILED', 'The automatic checks found problems', {
        errors: result.errors,
        warnings: result.warnings,
        block_submit: [...blocking].sort(),
        setting: 'quality.checks.block_submit',
      });
    if (row.task_type === 'subtitle_timing' && hasSubtitles(row)) {
      // Subtitle timing: the subtitle quality checks instead of the transcript ones.
      const [cues, limits, blocking] = await Promise.all([
        subtitlesService.checkInput(row.service_requests.id),
        settingsService.qualityCheckLimits(),
        settingsService.blockingCheckCodes(),
      ]);
      const result = cues?.length
        ? checkTrack(cues, limits, blocking)
        : {
            errors: [
              {
                code: 'NO_SUBTITLES',
                message: 'Open the subtitles and add cues first',
                limit: null,
                value: null,
              },
            ],
            warnings: [],
          };
      if (result.errors.length) throw refuse(result, blocking);
      warnings = result.warnings;
    } else if (usesTranscript(row)) {
      const [input, blocking] = await Promise.all([
        transcriptsService.checkInput(row.service_requests.id, row.service_requests.file_id),
        settingsService.blockingCheckCodes(),
      ]);
      const result = input
        ? submitChecks(input, blocking)
        : {
            errors: [
              {
                code: 'NO_TRANSCRIPT',
                message: 'Open the transcript and add segments first',
                limit: null,
                value: null,
              },
            ],
            warnings: [],
          };
      if (result.errors.length) throw refuse(result, blocking);
      warnings = result.warnings;
    }
    const updated = await repo.transaction(async (tx) => {
      const changed = await repo.updateIfStatus(tx, row.id, 'in_progress', {
        status: 'submitted',
        submitted_at: new Date(),
      });
      if (changed === 0) {
        throw new ConflictError('The task was changed by someone else; reload and try again');
      }
      await recordStatusHistory(tx, 'task', row.id, 'in_progress', 'submitted', user.id);
      await auditService.log({
        action: 'task.submit',
        entityType: 'task',
        entityId: row.id,
        before: { status: 'in_progress' },
        after: { status: 'submitted', warnings: warnings.map((w) => w.code) },
        context,
        tx,
      });
      return (await repo.findOwn(user.id, row.id, tx))!;
    });
    // A copy of what was submitted, so the reviewer can compare it with the next round.
    const kind = workKind(row.task_type, row.service_requests.services.code);
    if (kind) {
      await saveSubmissionSnapshot({
        taskId: row.id,
        kind,
        requestId: row.service_requests.id,
        fileId: row.service_requests.file_id,
        warnings,
      });
    }
    notificationService.notifyTaskSubmitted({ taskId: row.id, linguistId: user.id });
    return { ...(await oneTask(updated)), warnings };
  },

  /** Short-lived signed URLs through the file service (access rules and audit included). */
  async files(user: AuthUser, taskId: string, context: AuditContext) {
    const row = await loadOwn(user, taskId);
    const file = row.service_requests.files;
    if (!file) return { results: [] };
    const signed = await filesService.signedUrl(user, file.id, 'download', context);
    return { results: [{ ...fileSummary(file), download: signed }] };
  },

  async brief(user: AuthUser, taskId: string) {
    const row = await loadOwn(user, taskId);
    const request = row.service_requests;
    const [glossaries, styleGuides] = await Promise.all([
      repo.glossaries({
        organisationId: request.projects.organisation_id,
        languageId: request.source_language_id,
      }),
      repo.styleGuides({
        serviceId: request.service_id,
        organisationId: request.projects.organisation_id,
      }),
    ]);
    return {
      task: { id: row.id, reference: row.reference, task_type: row.task_type },
      instructions: row.instructions,
      client_notes: request.client_notes,
      options: request.options,
      glossaries: glossaries.map((g) => ({
        id: g.id,
        name: g.name,
        scope: g.organisation_id ? 'organisation' : 'global',
        source_language: g.languages_glossaries_source_language_idTolanguages.code,
        target_language: g.languages_glossaries_target_language_idTolanguages?.code ?? null,
        terms: g.glossary_terms,
      })),
      style_guides: styleGuides,
    };
  },

  async profile(user: AuthUser) {
    const row = await repo.findProfile(user.id);
    if (!row) {
      throw new NotFoundError('You do not have a linguist profile yet; please contact the team');
    }
    return toProfile(row);
  },

  async updateProfile(user: AuthUser, body: PatchProfileBody, context: AuditContext) {
    const before = await repo.findProfile(user.id);
    if (!before) {
      throw new NotFoundError('You do not have a linguist profile yet; please contact the team');
    }
    const updated = await repo.transaction(async (tx) => {
      const row = await repo.updateProfile(tx, user.id, { bio: body.bio || null });
      await auditService.log({
        action: 'linguist.profile_update',
        entityType: 'user',
        entityId: user.id,
        before: { bio: before.bio },
        after: { bio: row.bio },
        context,
        tx,
      });
      return row;
    });
    return toProfile(updated);
  },
};
