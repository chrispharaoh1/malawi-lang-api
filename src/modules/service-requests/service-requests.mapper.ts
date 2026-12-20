import { formatMoney } from '../../common/money.js';
import type { Language } from '../../middleware/language.js';
import { standardDueAt } from '../../services/request-due.js';
import { statusLabel, statusProgress } from '../projects/status-display.js';
import type { RequestRow } from './service-requests.repository.js';

/**
 * A service request for the client. A request of a draft project is shown as "draft"
 * (it is stored as "submitted": requests have no draft status).
 */
export function toRequestResponse(
  row: RequestRow,
  projectStatus: string,
  language: Language,
  statusBeforeHold?: string | null,
) {
  const status = projectStatus === 'draft' && row.status === 'submitted' ? 'draft' : row.status;
  return {
    id: row.id,
    reference: row.reference,
    project_id: row.project_id,
    status,
    status_label: statusLabel(status, language),
    progress: statusProgress(status, statusBeforeHold),
    service: { code: row.services.code, name: row.services.name, unit: row.services.unit },
    source_language: row.languages_service_requests_source_language_idTolanguages?.code ?? null,
    target_language: row.languages_service_requests_target_language_idTolanguages?.code ?? null,
    file: row.files
      ? {
          id: row.files.id,
          name: row.files.original_name,
          size_bytes: Number(row.files.size_bytes),
          duration_seconds: row.files.duration_seconds?.toNumber() ?? null,
          upload_status: row.files.upload_status,
          scan_status: row.files.scan_status,
        }
      : null,
    options: row.options,
    turnaround: row.turnaround_options
      ? {
          code: row.turnaround_options.code,
          name: row.turnaround_options.name,
          hours: row.turnaround_options.hours,
        }
      : null,
    difficulty: row.difficulty,
    quantity: row.quantity.toString(),
    unit: row.unit,
    unit_price: row.unit_price.toString(),
    line_total: formatMoney(row.line_total),
    currency: row.currency,
    due_at: row.due_at?.toISOString() ?? null,
    /** created_at + the turnaround: the due date without the client's requested deadline. */
    standard_due_at:
      standardDueAt(row.created_at, row.turnaround_options?.hours)?.toISOString() ?? null,
    /** The requested deadline is earlier than standard_due_at (the price is unchanged). */
    deadline_shorter_than_turnaround: row.deadline_shorter_than_turnaround,
    client_notes: row.client_notes,
    estimated_by_system: row.estimated_by_system,
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
  };
}
