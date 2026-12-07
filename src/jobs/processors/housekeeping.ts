import { logger } from '../../lib/logger.js';
import { autoApproveDeliverables } from '../../modules/deliverables/deliverables.service.js';
import { idempotencyService } from '../../services/idempotency.service.js';
import { alertOverdueTasks, cleanupAuthRecords } from '../../services/maintenance.service.js';
import { markOverdueInvoices } from '../../modules/invoices/invoices.service.js';
import { cleanupUnusedAttachments } from '../../modules/public/public.service.js';
import { expireOverdueQuotes } from '../../modules/quotes/quotes.service.js';
import { cleanupStaleUploads } from '../../modules/uploads/uploads.service.js';

/*
 * housekeeping (every hour). Each task runs on its own: one failing does not stop the others.
 * Logs counts only.
 * TODO: deadline-reminders, payout-statements and report-exports are separate jobs that come
 * with the modules that need them.
 */
const TASKS = {
  quotes_expired: () => expireOverdueQuotes(),
  invoices_overdue: () => markOverdueInvoices(),
  uploads_failed: () => cleanupStaleUploads(),
  attachments_removed: () => cleanupUnusedAttachments(),
  deliverables_auto_approved: () => autoApproveDeliverables(),
  tasks_overdue_alerted: () => alertOverdueTasks(),
  sessions_and_tokens_removed: () => cleanupAuthRecords(),
  idempotency_keys_removed: () => idempotencyService.purgeExpired(),
} as const;

export async function housekeeping(): Promise<Record<keyof typeof TASKS, number | null>> {
  const counts = {} as Record<keyof typeof TASKS, number | null>;
  for (const [name, task] of Object.entries(TASKS) as [
    keyof typeof TASKS,
    () => Promise<number>,
  ][]) {
    try {
      counts[name] = await task();
    } catch (err) {
      counts[name] = null;
      logger.error(
        { event: 'job.housekeeping_error', task: name, error: (err as Error).message },
        'Housekeeping task failed',
      );
    }
  }
  logger.info({ event: 'job.housekeeping', ...counts }, 'Housekeeping');
  return counts;
}
