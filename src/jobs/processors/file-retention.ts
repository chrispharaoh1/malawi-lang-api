import { runFileRetention } from '../../services/maintenance.service.js';

/*
 * file-retention (daily, 02:30 Malawi time). A dry run unless the setting
 * files.retention_delete_enabled is true; see runFileRetention for the rules.
 */
export async function fileRetention() {
  const report = await runFileRetention();
  // Counts only in the job result (ids are in the audit entry).
  return {
    mode: report.mode,
    source_due: report.source.due,
    deliverable_due: report.deliverable.due,
    removed: report.source.removed + report.deliverable.removed,
    protected: report.protected_count,
  };
}
