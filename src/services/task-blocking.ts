import { pickText } from '../common/localize.js';
import { isStaffTaskType, TASK_TYPE_LABELS, type TaskType } from '../config/pipelines.js';
import type { Language } from '../middleware/language.js';
import { taskBlockers } from './status-machine.js';

/*
 * Why a task cannot start yet (Prompt B4): every task shows
 *   blocked       true when the task has not started and an earlier step of its order is
 *                 not finished (status-machine taskBlockers, setting tasks.wait_for_staff_steps);
 *   blocked_by    those earlier steps: { task_id, task_number, title, task_type, staff_step,
 *                 status, assignee };
 *   unblock_hint  one sentence on what has to happen, for staff ("Complete or reassign
 *                 TSK-0010 (Intake check)") or for the linguist ("Waiting for: Intake check
 *                 (staff)"); null when not blocked.
 * Linguists do not see who holds the other steps (assignee is null for them).
 */

export interface SiblingTask {
  id: string;
  reference: string | null;
  task_type: string;
  sequence: number;
  status: string;
  users?: { id: string; full_name: string } | null;
}

export type BlockAudience = 'staff' | 'linguist';

export interface BlockedBy {
  task_id: string;
  task_number: string | null;
  title: string;
  task_type: string;
  staff_step: boolean;
  status: string;
  assignee: { id: string; full_name: string } | null;
}

export interface BlockState {
  blocked: boolean;
  blocked_by: BlockedBy[];
  unblock_hint: string | null;
}

/** Only a task that has not started can be held back by earlier steps. */
const WAITING_STATUSES = new Set(['queued']);

export function taskTitle(taskType: string, language: Language = 'en'): string {
  const label = TASK_TYPE_LABELS[taskType as TaskType];
  return label ? (pickText(label, language) ?? label.en) : taskType;
}

const name = (t: BlockedBy) => (t.task_number ? `${t.task_number} (${t.title})` : t.title);

function staffHint(blockers: BlockedBy[]): string {
  return blockers
    .map((t) =>
      t.assignee ? `Complete or reassign ${name(t)}` : `Assign or complete ${name(t)} (unassigned)`,
    )
    .join('; ');
}

function linguistHint(blockers: BlockedBy[]): string {
  return `Waiting for: ${blockers.map((t) => (t.staff_step ? `${t.title} (staff)` : t.title)).join(', ')}`;
}

export function blockState(
  task: { id: string; sequence: number; status: string },
  siblings: readonly SiblingTask[],
  options: { waitForStaffSteps: boolean; audience: BlockAudience; language?: Language },
): BlockState {
  if (!WAITING_STATUSES.has(task.status)) {
    return { blocked: false, blocked_by: [], unblock_hint: null };
  }
  const blockers = taskBlockers(task, siblings, options).map((t): BlockedBy => ({
    task_id: t.id,
    task_number: t.reference,
    title: taskTitle(t.task_type, options.language),
    task_type: t.task_type,
    staff_step: isStaffTaskType(t.task_type),
    status: t.status,
    assignee: options.audience === 'staff' ? (t.users ?? null) : null,
  }));
  if (!blockers.length) return { blocked: false, blocked_by: [], unblock_hint: null };
  return {
    blocked: true,
    blocked_by: blockers,
    unblock_hint: options.audience === 'staff' ? staffHint(blockers) : linguistHint(blockers),
  };
}

/** Groups sibling rows by request id (for lists). */
export function byRequest<T extends { service_request_id: string }>(rows: readonly T[]) {
  const map = new Map<string, T[]>();
  for (const row of rows) {
    const list = map.get(row.service_request_id) ?? [];
    list.push(row);
    map.set(row.service_request_id, list);
  }
  return map;
}
