import { AppError } from '../../common/errors.js';
import { settingsService } from '../../services/settings.service.js';
import { blockState } from '../../services/task-blocking.js';
import { workRepository as repo } from './work.repository.js';

/**
 * The transcript and subtitle editors: when none of the linguist's tasks on the order can be
 * edited and one of them is still queued because an earlier step is not finished, the answer
 * is 409 TASK_BLOCKED with blocked_by and unblock_hint (not TASK_NOT_EDITABLE, which means
 * "start the task first"). Null when nothing is blocked.
 */
export async function blockedEditError(
  requestId: string,
  ownTasks: readonly { id: string; sequence: number; status: string }[],
): Promise<AppError | null> {
  const queued = ownTasks.filter((t) => t.status === 'queued');
  if (!queued.length) return null;
  const [siblings, waitForStaffSteps] = await Promise.all([
    repo.siblings(requestId),
    settingsService.waitForStaffSteps(),
  ]);
  for (const task of queued) {
    const state = blockState(task, siblings, { waitForStaffSteps, audience: 'linguist' });
    if (state.blocked) {
      return new AppError(
        409,
        'TASK_BLOCKED',
        `This task cannot be edited yet. ${state.unblock_hint}.`,
        { task_id: task.id, blocked_by: state.blocked_by, unblock_hint: state.unblock_hint },
      );
    }
  }
  return null;
}
