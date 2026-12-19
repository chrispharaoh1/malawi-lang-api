import type { Prisma, projects, service_requests } from '@prisma/client';
import { AppError, ConflictError, NotFoundError } from '../common/errors.js';
import { isStaffTaskType } from '../config/pipelines.js';
import { statusMachineRepository } from './status-machine.repository.js';

/*
 * Status machine for projects and service requests.
 * The allowed transitions are data (below), each with who may make it:
 *   client  the client who owns the project (through the client portal);
 *   staff   an officer or admin (admin endpoints, later steps);
 *   system  the platform itself (payments, quote acceptance, automatic completion, jobs).
 * Clients may only submit a draft project and cancel before work starts.
 */

export const PROJECT_STATUSES = [
  'draft',
  'submitted',
  'under_review',
  'quote_sent',
  'awaiting_payment',
  'queued',
  'in_progress',
  'quality_review',
  'delivered',
  'completed',
  'on_hold',
  'cancelled',
  'refunded',
] as const;
export type ProjectStatus = (typeof PROJECT_STATUSES)[number];

/** A request has no draft: requests of a draft project stay "submitted". */
export const SERVICE_REQUEST_STATUSES = [
  'submitted',
  'under_review',
  'quote_sent',
  'awaiting_payment',
  'queued',
  'in_progress',
  'quality_review',
  'delivered',
  'revision_requested',
  'completed',
  'on_hold',
  'cancelled',
] as const;
export type ServiceRequestStatus = (typeof SERVICE_REQUEST_STATUSES)[number];

export type StatusEntity = 'project' | 'service_request';
export type StatusActor = 'client' | 'staff' | 'system';
/** Entities with rows in status_history (CHECK ck_status_history_entity_type). */
export type HistoryEntity = StatusEntity | 'quote' | 'invoice' | 'payment' | 'task' | 'ticket';

export interface Transition {
  from: string;
  to: string;
  actors: readonly StatusActor[];
}

const CLIENT = ['client'] as const;
const STAFF = ['staff'] as const;
const STAFF_SYSTEM = ['staff', 'system'] as const;
const CLIENT_STAFF = ['client', 'staff'] as const;
const ALL_ACTORS = ['client', 'staff', 'system'] as const;

/** Statuses that staff can put on hold and resume back to. */
const HOLDABLE = [
  'submitted',
  'under_review',
  'quote_sent',
  'awaiting_payment',
  'queued',
  'in_progress',
  'quality_review',
] as const;

const holdTransitions = (): Transition[] =>
  HOLDABLE.flatMap((status) => [
    { from: status, to: 'on_hold', actors: STAFF },
    { from: 'on_hold', to: status, actors: STAFF },
  ]);

/** The shared flow after submission (projects and requests). */
const sharedFlow: Transition[] = [
  { from: 'submitted', to: 'under_review', actors: STAFF_SYSTEM },
  { from: 'submitted', to: 'cancelled', actors: CLIENT_STAFF },
  { from: 'under_review', to: 'quote_sent', actors: STAFF },
  // No payment needed first (e.g. an organisation billed on account).
  { from: 'under_review', to: 'queued', actors: STAFF },
  { from: 'under_review', to: 'cancelled', actors: CLIENT_STAFF },
  // The client accepts the quote (recorded by the quotes module as a system change).
  { from: 'quote_sent', to: 'awaiting_payment', actors: STAFF_SYSTEM },
  // Quote declined or revised.
  { from: 'quote_sent', to: 'under_review', actors: STAFF_SYSTEM },
  { from: 'quote_sent', to: 'cancelled', actors: STAFF_SYSTEM },
  { from: 'awaiting_payment', to: 'queued', actors: STAFF_SYSTEM },
  { from: 'awaiting_payment', to: 'cancelled', actors: STAFF_SYSTEM },
  { from: 'queued', to: 'in_progress', actors: STAFF_SYSTEM },
  { from: 'queued', to: 'cancelled', actors: STAFF },
  { from: 'in_progress', to: 'quality_review', actors: STAFF_SYSTEM },
  { from: 'in_progress', to: 'cancelled', actors: STAFF },
  { from: 'quality_review', to: 'in_progress', actors: STAFF },
  { from: 'quality_review', to: 'delivered', actors: STAFF_SYSTEM },
  // Client approval or automatic completion after the review window.
  { from: 'delivered', to: 'completed', actors: STAFF_SYSTEM },
  { from: 'on_hold', to: 'cancelled', actors: STAFF },
  ...holdTransitions(),
];

export const TRANSITIONS: Record<StatusEntity, readonly Transition[]> = {
  project: [
    { from: 'draft', to: 'submitted', actors: CLIENT },
    { from: 'draft', to: 'cancelled', actors: CLIENT_STAFF },
    ...sharedFlow,
    // Rework after delivery happens on the requests; the project goes back to in progress.
    { from: 'delivered', to: 'in_progress', actors: STAFF_SYSTEM },
    { from: 'cancelled', to: 'refunded', actors: STAFF },
    { from: 'completed', to: 'refunded', actors: STAFF },
  ],
  service_request: [
    // The client approves a delivered request (POST /deliverables/{id}/approve); staff or
    // the system (auto-approval) can too.
    ...sharedFlow.filter((t) => !(t.from === 'delivered' && t.to === 'completed')),
    { from: 'delivered', to: 'completed', actors: ALL_ACTORS },
    // The client asks for changes (POST /deliverables/{id}/revisions).
    { from: 'delivered', to: 'revision_requested', actors: ALL_ACTORS },
    { from: 'revision_requested', to: 'in_progress', actors: STAFF_SYSTEM },
    { from: 'revision_requested', to: 'cancelled', actors: STAFF },
    // Staff decline a revision request (POST /admin/revisions/{id}/decision): back to the
    // delivered state the client was answering.
    { from: 'revision_requested', to: 'delivered', actors: STAFF },
  ],
};

/* ------------------------------------------------------------------------- */
/* Tasks                                                                      */
/* ------------------------------------------------------------------------- */

/** CHECK ck_tasks_status (docs/schema.sql). */
export const TASK_STATUSES = [
  'queued',
  'in_progress',
  'submitted',
  'returned',
  'approved',
  'cancelled',
] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];
/**
 * Who changes a task's status: staff (admin endpoints), the assigned linguist (linguist
 * workspace, a later step) or the system (e.g. reassignment puts work back in the queue).
 */
export type TaskActor = 'staff' | 'linguist' | 'system';

export const TASK_TRANSITIONS: readonly {
  from: TaskStatus;
  to: TaskStatus;
  actors: readonly TaskActor[];
  /** Only for staff-only task types (intake_check, qa_review, deliver). */
  staffTypesOnly?: true;
}[] = [
  // Staff (POST /admin/tasks/{id}/status and DELETE /admin/tasks/{id}).
  { from: 'queued', to: 'cancelled', actors: ['staff'] },
  { from: 'submitted', to: 'approved', actors: ['staff'] },
  { from: 'submitted', to: 'returned', actors: ['staff'] },
  // Staff finish their own staff-only steps directly (there is no submit for them).
  { from: 'queued', to: 'approved', actors: ['staff'], staffTypesOnly: true },
  { from: 'in_progress', to: 'approved', actors: ['staff'], staffTypesOnly: true },
  // The linguist (linguist workspace step).
  { from: 'queued', to: 'in_progress', actors: ['linguist'] },
  { from: 'in_progress', to: 'submitted', actors: ['linguist'] },
  { from: 'returned', to: 'in_progress', actors: ['linguist'] },
  // Reassigning work that had started puts it back in the queue for the new assignee.
  { from: 'in_progress', to: 'queued', actors: ['system'] },
  { from: 'submitted', to: 'queued', actors: ['system'] },
];

/** `taskType` is needed for the staff-only moves; without it they are not allowed. */
export function canTransitionTask(
  from: string,
  to: string,
  actor: TaskActor,
  taskType?: string,
): boolean {
  return TASK_TRANSITIONS.some(
    (t) =>
      t.from === from &&
      t.to === to &&
      t.actors.includes(actor) &&
      (!t.staffTypesOnly || (taskType !== undefined && isStaffTaskType(taskType))),
  );
}

export interface TaskOrderOptions {
  /**
   * false: earlier staff steps (intake_check, qa_review, deliver) never block a task
   * (setting tasks.wait_for_staff_steps). Default true.
   */
  waitForStaffSteps?: boolean;
}

/**
 * The earlier tasks of the same request a task waits for: lower sequence, not cancelled and
 * not approved (staff steps left out when waitForStaffSteps is false), in sequence order.
 */
export function taskBlockers<
  T extends { id: string; sequence: number; status: string; task_type?: string },
>(
  task: { id: string; sequence: number },
  siblings: readonly T[],
  options: TaskOrderOptions = {},
): T[] {
  const waitForStaff = options.waitForStaffSteps ?? true;
  return siblings
    .filter(
      (t) =>
        t.id !== task.id &&
        t.sequence < task.sequence &&
        t.status !== 'cancelled' &&
        t.status !== 'approved' &&
        (waitForStaff || t.task_type === undefined || !isStaffTaskType(t.task_type)),
    )
    .sort((a, b) => a.sequence - b.sequence);
}

/**
 * True when a task can be worked: every earlier task of its request (lower sequence, not
 * cancelled) is approved; see taskBlockers. Enforced when a linguist starts a task; the
 * admin endpoints only show it.
 */
export function isTaskReady(
  task: { id: string; sequence: number },
  siblings: readonly { id: string; sequence: number; status: string; task_type?: string }[],
  options: TaskOrderOptions = {},
): boolean {
  return taskBlockers(task, siblings, options).length === 0;
}

export function canTransition(
  entity: StatusEntity,
  from: string,
  to: string,
  actor: StatusActor,
): boolean {
  return TRANSITIONS[entity].some(
    (t) => t.from === from && t.to === to && t.actors.includes(actor),
  );
}

export interface ChangeStatusOptions {
  /** users.id of whoever made the change; null for the system. */
  actorId: string | null;
  /** Who is acting, for the transition rules. */
  actor: StatusActor;
  reason?: string | null;
  /**
   * The status the caller saw. When given, the update only succeeds if the row still has it
   * (optimistic check); when left out, the current status is read inside the transaction.
   */
  expectedFrom?: string;
  /** Other columns to set in the same UPDATE (e.g. submitted_at, cancelled_at). */
  data?: Record<string, unknown>;
}

export function changeStatus(
  tx: Prisma.TransactionClient,
  entity: 'project',
  id: string,
  to: string,
  options: ChangeStatusOptions,
): Promise<projects>;
export function changeStatus(
  tx: Prisma.TransactionClient,
  entity: 'service_request',
  id: string,
  to: string,
  options: ChangeStatusOptions,
): Promise<service_requests>;
/**
 * Moves an entity to `to` inside the caller's transaction:
 *  - 409 INVALID_STATUS_TRANSITION if the move is not allowed for this actor;
 *  - UPDATE ... WHERE status = expected; 409 CONFLICT if someone changed it meanwhile;
 *  - writes a status_history row and returns the updated row.
 */
export async function changeStatus(
  tx: Prisma.TransactionClient,
  entity: StatusEntity,
  id: string,
  to: string,
  options: ChangeStatusOptions,
): Promise<projects | service_requests> {
  const from =
    options.expectedFrom ?? (await statusMachineRepository.currentStatus(tx, entity, id));
  if (from === null) {
    throw new NotFoundError(
      entity === 'project' ? 'Project not found' : 'Service request not found',
    );
  }
  if (!canTransition(entity, from, to, options.actor)) {
    throw new AppError(
      409,
      'INVALID_STATUS_TRANSITION',
      `Cannot change status from "${from}" to "${to}"`,
      { entity, from, to },
    );
  }

  const changed = await statusMachineRepository.updateIfStatus(tx, entity, id, from, {
    ...options.data,
    status: to,
    updated_at: new Date(),
  });
  if (changed === 0) {
    throw new ConflictError('The status was changed by someone else; reload and try again', {
      entity,
      expected: from,
    });
  }

  await statusMachineRepository.insertHistory(tx, {
    entityType: entity,
    entityId: id,
    fromStatus: from,
    toStatus: to,
    changedBy: options.actorId,
    reason: options.reason ?? null,
  });

  return entity === 'project'
    ? statusMachineRepository.findProject(tx, id)
    : statusMachineRepository.findServiceRequest(tx, id);
}

/**
 * Writes a status_history row for a quote, invoice, payment, task or support ticket. Their statuses are changed by
 * their own modules (with conditional updates); this only records the change.
 */
export async function recordStatusHistory(
  tx: Prisma.TransactionClient,
  entity: 'quote' | 'invoice' | 'payment' | 'task' | 'ticket',
  id: string,
  from: string | null,
  to: string,
  changedBy: string | null,
  reason: string | null = null,
): Promise<void> {
  await statusMachineRepository.insertHistory(tx, {
    entityType: entity,
    entityId: id,
    fromStatus: from,
    toStatus: to,
    changedBy,
    reason,
  });
}

/**
 * Moves a project from `from` to `to`, and every one of its requests that is also in `from`
 * (requests in other statuses, e.g. cancelled, are left alone). Same rules as changeStatus.
 */
export async function changeProjectAndRequests(
  tx: Prisma.TransactionClient,
  projectId: string,
  from: string,
  to: string,
  options: Omit<ChangeStatusOptions, 'expectedFrom'>,
): Promise<projects> {
  const project = await changeStatus(tx, 'project', projectId, to, {
    ...options,
    expectedFrom: from,
  });
  const requests = await statusMachineRepository.requestsWithStatus(tx, projectId, from);
  for (const request of requests) {
    await changeStatus(tx, 'service_request', request.id, to, {
      actorId: options.actorId,
      actor: options.actor,
      reason: options.reason,
      expectedFrom: from,
    });
  }
  return project;
}
