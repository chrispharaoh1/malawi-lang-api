import { formatDate } from '../../../common/dates.js';
import { formatMoney } from '../../../common/money.js';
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
};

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
  };
}
