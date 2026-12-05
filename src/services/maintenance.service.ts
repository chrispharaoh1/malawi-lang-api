import { logger } from '../lib/logger.js';
import { storage } from '../lib/storage.js';
import { auditService, type AuditContext } from './audit.service.js';
import { maintenanceRepository as repo, type RetentionFile } from './maintenance.repository.js';
import { notificationService, safeErrorMessage } from './notification.service.js';
import { settingsService } from './settings.service.js';

const DAY = 86_400_000;
const SYSTEM: AuditContext = { actorId: null, ipAddress: null, userAgent: null };

/** Overdue tasks read per page, and most alerts sent per run (the next run sends the rest). */
const OVERDUE_PAGE = 200;
const OVERDUE_MAX_ALERTS = 500;
/** Expired or revoked sessions and used tokens are kept this long, for investigations. */
export const AUTH_RECORD_GRACE_DAYS = 30;
/** Files per kind per retention run. */
export const RETENTION_BATCH = 500;

/**
 * Overdue tasks (housekeeping, hourly): the assignee and whoever assigned the task are told
 * once per deadline. A later deadline (the task was extended) can alert again.
 */
export async function alertOverdueTasks(now = new Date()): Promise<number> {
  let count = 0;
  let after: string | null = null;
  // Pages through every overdue task, so tasks already alerted never crowd out new ones.
  while (count < OVERDUE_MAX_ALERTS) {
    const tasks = await repo.overdueTasks(now, OVERDUE_PAGE, after);
    if (tasks.length === 0) break;
    after = tasks[tasks.length - 1].id;
    count += await alertPage(tasks);
  }
  return count;
}

async function alertPage(
  tasks: { id: string; assignee_id: string | null; due_at: Date | null }[],
): Promise<number> {
  const alerted = await repo.lastOverdueAlerts(tasks.map((t) => t.id));
  let count = 0;
  for (const task of tasks) {
    const last = alerted.get(task.id);
    if (!task.assignee_id || !task.due_at || (last && last > task.due_at)) continue;
    try {
      const assignedById = await repo.lastAssigner(task.id);
      if (
        (await notificationService.notifyTaskOverdue({
          taskId: task.id,
          assigneeId: task.assignee_id,
          assignedById,
        })) > 0
      ) {
        count += 1;
      }
    } catch (err) {
      logger.warn(
        { event: 'task.overdue_alert_error', task_id: task.id, error: safeErrorMessage(err) },
        'Overdue task alert not sent; retried next run',
      );
    }
  }
  return count;
}

/**
 * Removes sessions and one-time tokens that expired, were revoked or were used more than 30
 * days ago (housekeeping, hourly). Nothing still usable is touched.
 */
export async function cleanupAuthRecords(now = new Date()): Promise<number> {
  const before = new Date(now.getTime() - AUTH_RECORD_GRACE_DAYS * DAY);
  const sessions = await repo.deleteOldSessions(before);
  const tokens = await repo.deleteOldAuthTokens(before);
  return sessions + tokens;
}

export interface RetentionReport {
  mode: 'dry_run' | 'delete';
  source: { days: number; due: number; removed: number; ids: string[] };
  deliverable: { days: number; due: number; removed: number; ids: string[] };
  /** Due by age but kept: the project is disputed, unpaid or has money in progress. */
  protected_count: number;
  failed_ids: string[];
}

/**
 * File retention (daily job "file-retention"). Source media are kept
 * files.retention_source_days after the project is completed, deliverables
 * files.retention_deliverable_days after approval. Files of protected projects (open billing
 * or delivery ticket, open revision, unpaid invoice, pending payment or refund) are never
 * removed.
 *
 * Dry run unless the setting files.retention_delete_enabled is true: then each file's object
 * is deleted from storage and the row is marked deleted (kept, for the audit trail). Every
 * run writes one audit entry with the counts and file ids (never contents).
 * TODO(launch): tell clients 14 days before their files are removed (docs/Phase1_Status.md).
 */
export async function runFileRetention(now = new Date()): Promise<RetentionReport> {
  const days = await settingsService.retentionDays();
  const remove = await settingsService.retentionDeleteEnabled();
  const sourceBefore = new Date(now.getTime() - days.source * DAY);
  const deliverableBefore = new Date(now.getTime() - days.deliverable * DAY);

  const [source, deliverable, sourceAll, deliverableAll] = await Promise.all([
    repo.sourceFilesDue(sourceBefore, RETENTION_BATCH),
    repo.deliverableFilesDue(deliverableBefore, RETENTION_BATCH),
    repo.sourceFilesDue(sourceBefore, RETENTION_BATCH, true),
    repo.deliverableFilesDue(deliverableBefore, RETENTION_BATCH, true),
  ]);
  const due = new Set([...source, ...deliverable].map((f) => f.id));
  const protectedCount = new Set(
    [...sourceAll, ...deliverableAll].map((f) => f.id).filter((id) => !due.has(id)),
  ).size;

  const failed: string[] = [];
  const removeAll = async (files: RetentionFile[]): Promise<string[]> => {
    if (!remove) return [];
    const done: string[] = [];
    for (const file of files) {
      try {
        await storage().deleteObject(file.storage_key);
        done.push(file.id);
      } catch (err) {
        failed.push(file.id);
        logger.warn(
          { event: 'files.retention_error', file_id: file.id, error: safeErrorMessage(err) },
          'File could not be removed from storage; retried next run',
        );
      }
    }
    await repo.markRemoved(done, now);
    return done;
  };
  const removedSource = await removeAll(source);
  const removedDeliverable = await removeAll(deliverable);

  const report: RetentionReport = {
    mode: remove ? 'delete' : 'dry_run',
    source: {
      days: days.source,
      due: source.length,
      removed: removedSource.length,
      ids: source.map((f) => f.id),
    },
    deliverable: {
      days: days.deliverable,
      due: deliverable.length,
      removed: removedDeliverable.length,
      ids: deliverable.map((f) => f.id),
    },
    protected_count: protectedCount,
    failed_ids: failed,
  };
  await auditService.log({
    action: remove ? 'files.retention_delete' : 'files.retention_dry_run',
    entityType: 'file',
    entityId: null,
    before: null,
    after: { ...report, run_at: now.toISOString() },
    context: SYSTEM,
  });
  logger.info(
    {
      event: 'files.retention',
      mode: report.mode,
      source_due: report.source.due,
      deliverable_due: report.deliverable.due,
      removed: removedSource.length + removedDeliverable.length,
      protected: protectedCount,
      failed: failed.length,
    },
    remove ? 'File retention run' : 'File retention dry run (nothing removed)',
  );
  return report;
}
