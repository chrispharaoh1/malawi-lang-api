import { formatDate } from '../../../common/dates.js';
import { formatMoney } from '../../../common/money.js';
import { standardDueAt } from '../../../services/request-due.js';
import { formatQuantity, formatUnitPrice } from '../../invoices/invoices.mapper.js';
import type {
  AdminRequestDetailRow,
  AdminRequestRow,
  adminRequestsRepository,
} from './requests.repository.js';

type Tag = { id: string; name: string; colour: string };

/** A request in the admin list. Never contains storage keys. */
export function toAdminRequest(row: AdminRequestRow, tags: Tag[] = []) {
  const client = row.projects.users_projects_client_user_idTousers;
  return {
    id: row.id,
    reference: row.reference,
    status: row.status,
    priority: row.priority,
    difficulty: row.difficulty,
    service: row.services,
    source_language: row.languages_service_requests_source_language_idTolanguages?.code ?? null,
    target_language: row.languages_service_requests_target_language_idTolanguages?.code ?? null,
    quantity: formatQuantity(row.quantity),
    unit: row.unit,
    unit_price: formatUnitPrice(row.unit_price),
    line_total: formatMoney(row.line_total),
    currency: row.currency,
    estimated_by_system: row.estimated_by_system,
    due_at: row.due_at,
    is_overdue:
      row.due_at !== null &&
      row.due_at < new Date() &&
      !['delivered', 'completed', 'cancelled'].includes(row.status),
    /** created_at + the turnaround: the due date without the client's requested deadline. */
    standard_due_at: standardDueAt(row.created_at, row.turnaround_options?.hours),
    /** The client's requested deadline is earlier than standard_due_at (price unchanged). */
    deadline_shorter_than_turnaround: row.deadline_shorter_than_turnaround,
    project: {
      id: row.projects.id,
      reference: row.projects.reference,
      title: row.projects.title,
      status: row.projects.status,
    },
    client: { id: client.id, full_name: client.full_name, email: client.email },
    organisation: row.projects.organisations,
    file: row.files ? { id: row.files.id, name: row.files.original_name } : null,
    assigned_officer: row.users,
    tags,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

type Extra = {
  quotes: Awaited<ReturnType<typeof adminRequestsRepository.projectQuotes>>;
  invoices: Awaited<ReturnType<typeof adminRequestsRepository.projectInvoices>>;
  history: Awaited<ReturnType<typeof adminRequestsRepository.statusHistory>>;
  tags: Tag[];
  notesCount: number;
  transcripts?: Awaited<ReturnType<typeof adminRequestsRepository.transcripts>>;
  tracks?: Awaited<ReturnType<typeof adminRequestsRepository.subtitleTracks>>;
  /** Setting delivery.require_payment (default true). */
  requirePayment?: boolean;
};

/** Invoice statuses that still owe money (the payment gate of publishing). */
const UNPAID_INVOICE = new Set(['issued', 'partially_paid', 'overdue']);

/**
 * The payment check publishing applies (Prompt B7), so the delivery checklist can block exactly
 * as POST /admin/deliverables/{id}/publish will: require_payment is the setting
 * delivery.require_payment; payment_terms_days the organisation's terms (0 when none: such
 * organisations are not checked); payment_required true when publishing would answer
 * 409 PAYMENT_REQUIRED now (a super admin may still override with a reason).
 */
function toDeliveryChecks(row: AdminRequestDetailRow, extra: Extra) {
  const requirePayment = extra.requirePayment ?? true;
  const termsDays = row.projects.organisations?.payment_terms_days ?? 0;
  const unpaid = extra.invoices
    .filter((i) => UNPAID_INVOICE.has(i.status) && i.total.greaterThan(i.amount_paid))
    .map(toInvoiceSummary);
  const checked = requirePayment && termsDays <= 0;
  return {
    require_payment: requirePayment,
    setting: 'delivery.require_payment',
    payment_terms_days: termsDays,
    payment_checked: checked,
    payment_required: checked && unpaid.length > 0,
    unpaid_invoices: unpaid,
  };
}

/**
 * Who approved the delivered work: the last change of the request to completed. A change made
 * by a person is a client approval (approved_by them); one without a person is the automatic
 * approval after the review window (approved_by null). Null when not approved.
 */
export function toApproval(history: Extra['history']) {
  const done = [...history].reverse().find((h) => h.to_status === 'completed');
  if (!done) return null;
  return {
    approved_at: done.changed_at,
    automatic: done.users === null,
    approved_by: done.users,
  };
}

export function toHistoryEntry(row: Extra['history'][number]) {
  return {
    id: Number(row.id),
    from_status: row.from_status,
    to_status: row.to_status,
    reason: row.reason,
    changed_at: row.changed_at,
    changed_by: row.users,
  };
}

export function toQuoteSummary(row: Extra['quotes'][number]) {
  return {
    id: row.id,
    reference: row.reference,
    version: row.version,
    status: row.status,
    currency: row.currency,
    total: formatMoney(row.total),
    valid_until: row.valid_until ? formatDate(row.valid_until) : null,
    sent_at: row.sent_at,
  };
}

export function toInvoiceSummary(row: Extra['invoices'][number]) {
  return {
    id: row.id,
    reference: row.reference,
    status: row.status,
    currency: row.currency,
    total: formatMoney(row.total),
    amount_paid: formatMoney(row.amount_paid),
    balance_due: formatMoney(row.total.minus(row.amount_paid)),
    issued_at: row.issued_at,
    due_at: row.due_at ? formatDate(row.due_at) : null,
  };
}

/** The full request for staff: project, contacts, file, price, tasks, money and history. */
export function toAdminRequestDetail(row: AdminRequestDetailRow, extra: Extra) {
  const project = row.projects;
  const client = project.users_projects_client_user_idTousers;
  const file = row.files;
  return {
    ...toAdminRequest(row, extra.tags),
    options: row.options,
    turnaround: row.turnaround_options,
    client_notes: row.client_notes,
    project: {
      id: project.id,
      reference: project.reference,
      title: project.title,
      description: project.description,
      purpose: project.purpose,
      status: project.status,
      deadline_at: project.deadline_at,
      is_confidential: project.is_confidential,
      contact_preference: project.contact_preference,
      source: project.source,
      currency: project.currency,
      total_amount: formatMoney(project.total_amount),
      assigned_officer: project.users_projects_assigned_officer_idTousers,
    },
    client: {
      id: client.id,
      full_name: client.full_name,
      email: client.email,
      phone: client.phone,
    },
    organisation: project.organisations,
    file: file
      ? {
          id: file.id,
          name: file.original_name,
          kind: file.kind,
          mime_type: file.mime_type,
          size_bytes: Number(file.size_bytes),
          duration_seconds: file.duration_seconds ? Number(file.duration_seconds) : null,
          upload_status: file.upload_status,
          scan_status: file.scan_status,
        }
      : null,
    tasks: row.tasks.map((t) => ({
      id: t.id,
      reference: t.reference,
      task_type: t.task_type,
      sequence: t.sequence,
      status: t.status,
      due_at: t.due_at,
      assignee: t.users,
    })),
    quotes: extra.quotes.map(toQuoteSummary),
    invoices: extra.invoices.map(toInvoiceSummary),
    history: extra.history.map(toHistoryEntry),
    notes_count: extra.notesCount,
    transcripts: (extra.transcripts ?? []).map((t) => ({
      id: t.id,
      file_id: t.file_id,
      version: t.version,
      status: t.status,
      style: t.style,
      word_count: t.word_count,
      language: t.languages,
      updated_at: t.updated_at,
    })),
    subtitle_tracks: (extra.tracks ?? []).map((t) => ({
      id: t.id,
      version: t.version,
      status: t.status,
      track_type: t.track_type,
      format: t.format,
      cue_count: t._count.subtitle_cues,
      language: t.languages,
      updated_at: t.updated_at,
    })),
    approval: toApproval(extra.history),
    delivery_checks: toDeliveryChecks(row, extra),
  };
}
