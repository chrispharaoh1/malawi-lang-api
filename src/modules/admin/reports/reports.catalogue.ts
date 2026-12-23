/*
 * Admin reports (Prompt B11): what each report is, which filters and group_by values it takes,
 * which tables it can show, and the definitions it uses. GET /admin/reports returns this list;
 * docs/API_Endpoints.md repeats the definitions.
 *
 * Shared definitions (the same words mean the same thing in every report, the dashboard and the
 * lists):
 *   open request     status not delivered, completed or cancelled (dashboard "not finished");
 *   late request     delivered after due_at, or open with due_at already past (dashboard
 *                    "overdue");
 *   at risk          open, due_at within the next 24 hours (dashboard "due within 24 hours");
 *   open task        status queued, in_progress, submitted or returned (dashboard workload);
 *   unpaid invoice   status issued, partially_paid or overdue; balance = total - amount_paid;
 *   overdue invoice  unpaid with status overdue or due_at before today (finance summary);
 *   invoiced         invoices issued in the range, not draft or void (finance summary);
 *   paid             payments confirmed in the range (finance summary "collected");
 *   counted project  not draft: a draft project's requests, tasks, deliveries, reviews and
 *                    invoices count nowhere, in the reports or on the dashboard (Prompt B11b).
 * Dates are Malawi time (Africa/Blantyre, UTC+2); "from" and "to" are whole days, inclusive.
 */

export const REPORT_GROUPS = [
  'operations',
  'finance',
  'linguists',
  'quality',
  'customers',
  'delivery',
  'system',
] as const;
export type ReportGroup = (typeof REPORT_GROUPS)[number];

export const TIME_GROUPS = ['day', 'week', 'month'] as const;
export type TimeGroup = (typeof TIME_GROUPS)[number];

export const GROUP_BY_VALUES = [
  ...TIME_GROUPS,
  'status',
  'service',
  'language_pair',
  'organisation',
  'payment_method',
  'provider',
  'linguist',
  'task_type',
  'stage',
  'reason_type',
] as const;
export type GroupBy = (typeof GROUP_BY_VALUES)[number];

export const FILTER_KEYS = [
  'service',
  'source_language',
  'target_language',
  'organisation',
  'linguist',
  'status',
  'currency',
] as const;
export type FilterKey = (typeof FILTER_KEYS)[number];

export const TABLE_KEYS = [
  'breakdown',
  'late',
  'no_pay_rate',
  'return_reasons',
  'top_clients',
  'notifications',
  'webhooks',
  'files',
  'jobs',
  'maintenance',
] as const;
export type TableKey = (typeof TABLE_KEYS)[number];

export const REPORT_KEYS = [
  'requests-overview',
  'turnaround',
  'queue-by-stage',
  'revenue',
  'payments',
  'client-balances',
  'linguist-pay',
  'linguist-workload',
  'quality-reviews',
  'revisions',
  'customers',
  'delivery',
  'system-health',
] as const;
export type ReportKey = (typeof REPORT_KEYS)[number];

export const REQUEST_STATUSES = [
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

/** Payment outcomes (payments report): payment statuses grouped. */
export const PAYMENT_OUTCOMES = ['paid', 'failed', 'cancelled', 'expired', 'pending'] as const;

export interface TableDef {
  key: TableKey;
  title: string;
  /** True when the rows follow group_by. */
  uses_group_by: boolean;
}

export interface ReportDef {
  key: ReportKey;
  title: string;
  group: ReportGroup;
  description: string;
  /** False for "now" snapshots: from and to are accepted but do not change the numbers. */
  uses_range: boolean;
  filters: readonly FilterKey[];
  /** Allowed values of `status` when it is a filter. */
  status_values?: readonly string[];
  group_by: { options: readonly GroupBy[]; default: GroupBy } | null;
  /** The first table is the default. */
  tables: readonly TableDef[];
  definitions: readonly { term: string; meaning: string }[];
}

const breakdown = (usesGroupBy = true): TableDef => ({
  key: 'breakdown',
  title: 'Breakdown',
  uses_group_by: usesGroupBy,
});

const REQUEST_FILTERS = ['service', 'source_language', 'target_language', 'organisation'] as const;

export const REPORTS: readonly ReportDef[] = [
  {
    key: 'requests-overview',
    title: 'Requests overview',
    group: 'operations',
    description: 'Service requests created in the range, by status, service and language pair.',
    uses_range: true,
    filters: [...REQUEST_FILTERS, 'status', 'currency'],
    status_values: REQUEST_STATUSES,
    group_by: {
      options: ['day', 'week', 'month', 'status', 'service', 'language_pair'],
      default: 'day',
    },
    tables: [breakdown()],
    definitions: [
      {
        term: 'request',
        meaning:
          'A service request of a project that is not deleted or a draft (as on the dashboard), counted on the day it was created.',
      },
      { term: 'open', meaning: 'Status now not delivered, completed or cancelled.' },
      { term: 'delivered', meaning: 'Status now delivered or completed.' },
      {
        term: 'value',
        meaning: 'The requests’ line totals as estimated or quoted, per currency (before tax).',
      },
    ],
  },
  {
    key: 'turnaround',
    title: 'Turnaround and on-time delivery',
    group: 'operations',
    description:
      'Time from submission to first delivery and the on-time rate, with the late and at-risk requests.',
    uses_range: true,
    filters: [...REQUEST_FILTERS],
    group_by: { options: ['service', 'language_pair', 'day', 'week', 'month'], default: 'service' },
    tables: [
      breakdown(),
      { key: 'late', title: 'Late and at-risk requests', uses_group_by: false },
    ],
    definitions: [
      {
        term: 'delivered',
        meaning:
          'A request whose first delivery (earliest deliverables.delivered_at) is in the range; time groups use that day.',
      },
      {
        term: 'turnaround',
        meaning:
          'Hours from the project’s submitted_at (the request’s created_at when the project has none) to the request’s first delivery (average and median).',
      },
      {
        term: 'on time',
        meaning:
          'First delivery on or before due_at. The on-time rate counts only delivered requests with a due_at.',
      },
      {
        term: 'late',
        meaning:
          'Delivered after due_at (first delivery in the range), or open now with due_at already past (any creation date).',
      },
      {
        term: 'at risk',
        meaning:
          'Open now with due_at within the next 24 hours. hours_past_due is negative: the hours left.',
      },
    ],
  },
  {
    key: 'queue-by-stage',
    title: 'Work queue by stage',
    group: 'operations',
    description: 'Open tasks now per stage, their oldest age and how many have nobody assigned.',
    uses_range: false,
    filters: [...REQUEST_FILTERS, 'linguist'],
    group_by: { options: ['stage', 'task_type'], default: 'stage' },
    tables: [breakdown()],
    definitions: [
      { term: 'open task', meaning: 'Task status queued, in_progress, submitted or returned.' },
      {
        term: 'stage',
        meaning:
          'intake = intake_check; work = transcribe, translate, subtitle_timing, script_check, record, edit_audio; proofread = proofread; review = qa_review; delivery = deliver.',
      },
      { term: 'oldest age', meaning: 'Hours since the oldest open task was created.' },
      { term: 'snapshot', meaning: 'Counted now; from and to do not change the numbers.' },
    ],
  },
  {
    key: 'revenue',
    title: 'Revenue',
    group: 'finance',
    description:
      'Invoiced, paid, outstanding and overdue per currency, with overdue ageing, by period, service or organisation.',
    uses_range: true,
    filters: ['currency', 'organisation', 'service'],
    group_by: { options: ['month', 'week', 'day', 'organisation', 'service'], default: 'month' },
    tables: [breakdown()],
    definitions: [
      {
        term: 'invoiced',
        meaning: 'Invoices issued in the range (issued_at), not draft or void: their totals.',
      },
      { term: 'paid', meaning: 'Payments confirmed in the range (confirmed_at).' },
      {
        term: 'outstanding (summary)',
        meaning:
          'Now: the balance (total - amount_paid) of every unpaid invoice (issued, partially_paid, overdue), as in the finance summary.',
      },
      {
        term: 'overdue (summary)',
        meaning:
          'Now: unpaid invoices with status overdue or due_at before today. Ageing: days past due_at (0-30, 31-60, 61+); no due_at counts as 0-30.',
      },
      {
        term: 'outstanding and overdue (rows)',
        meaning:
          'The current balance of the invoices issued in that row (period or organisation) and in the range.',
      },
      {
        term: 'by service',
        meaning:
          'Invoice lines (before discount and tax) of invoices issued in the range, per service of the line’s request; lines without a request are "Other". Payments cannot be split by service, so paid, outstanding and overdue are empty.',
      },
      {
        term: 'organisation',
        meaning:
          'The invoice’s organisation; invoices without one are grouped per client (client_type individual).',
      },
    ],
  },
  {
    key: 'payments',
    title: 'Payments',
    group: 'finance',
    description:
      'Payment attempts and outcomes, success rate by method and provider, per currency.',
    uses_range: true,
    filters: ['currency', 'organisation', 'status'],
    status_values: PAYMENT_OUTCOMES,
    group_by: {
      options: ['payment_method', 'provider', 'day', 'week', 'month'],
      default: 'payment_method',
    },
    tables: [breakdown()],
    definitions: [
      { term: 'attempt', meaning: 'A payment initiated in the range (initiated_at).' },
      {
        term: 'outcome',
        meaning:
          'paid = confirmed or refunded; failed = failed or rejected; cancelled; expired; pending = initiated or pending.',
      },
      {
        term: 'success rate',
        meaning: 'paid / (paid + failed + cancelled + expired); pending attempts are left out.',
      },
    ],
  },
  {
    key: 'client-balances',
    title: 'Client balances',
    group: 'finance',
    description: 'Outstanding balance per organisation or client and their oldest unpaid invoice.',
    uses_range: false,
    filters: ['currency', 'organisation'],
    group_by: null,
    tables: [breakdown(false)],
    definitions: [
      {
        term: 'outstanding',
        meaning: 'Now: balance of unpaid invoices (issued, partially_paid, overdue).',
      },
      { term: 'overdue', meaning: 'Status overdue, or unpaid with due_at before today.' },
      {
        term: 'client',
        meaning: 'The invoice’s organisation, or the client when the invoice has none.',
      },
      { term: 'snapshot', meaning: 'Counted now; from and to do not change the numbers.' },
    ],
  },
  {
    key: 'linguist-pay',
    title: 'Linguist pay',
    group: 'linguists',
    description:
      'Tasks completed, earned, paid and owed per linguist and task type, and completed tasks without a pay rate.',
    uses_range: true,
    filters: ['linguist', 'service', 'currency'],
    group_by: { options: ['linguist', 'task_type', 'day', 'week', 'month'], default: 'linguist' },
    tables: [
      breakdown(),
      { key: 'no_pay_rate', title: 'Completed tasks without a pay rate', uses_group_by: false },
    ],
    definitions: [
      {
        term: 'completed',
        meaning:
          'A linguist task (not intake_check, qa_review or deliver) approved in the range (approved_at).',
      },
      { term: 'earned', meaning: 'pay_amount of the completed tasks, in the task’s currency.' },
      { term: 'paid', meaning: 'Payout items of those tasks in a payout with status paid.' },
      { term: 'owed', meaning: 'earned - paid.' },
      {
        term: 'NO_PAY_RATE',
        meaning:
          'A completed task with no pay_rate (the same rule as the task warning). Fix it with PATCH /admin/tasks/{taskId}.',
      },
    ],
  },
  {
    key: 'linguist-workload',
    title: 'Linguist workload',
    group: 'linguists',
    description: 'Open tasks now, average time per task, rework and late rates per linguist.',
    uses_range: true,
    filters: ['linguist', 'service'],
    group_by: { options: ['linguist', 'task_type'], default: 'linguist' },
    tables: [breakdown()],
    definitions: [
      {
        term: 'open tasks',
        meaning:
          'Now: assigned linguist tasks with status queued, in_progress, submitted or returned.',
      },
      { term: 'completed', meaning: 'Linguist tasks approved in the range.' },
      {
        term: 'average hours',
        meaning:
          'Completed tasks: hours from started_at (else assigned_at) to the last submitted_at.',
      },
      {
        term: 'return rate',
        meaning: 'Reviews in the range that returned the work / reviews approved or returned.',
      },
      {
        term: 'late rate',
        meaning:
          'Completed tasks last submitted after their due_at / completed tasks with a due_at.',
      },
    ],
  },
  {
    key: 'quality-reviews',
    title: 'Quality reviews',
    group: 'quality',
    description:
      'Reviews approved and returned by service, task type and linguist, top return reasons and rounds before approval.',
    uses_range: true,
    filters: ['service', 'linguist'],
    group_by: { options: ['service', 'task_type', 'linguist'], default: 'service' },
    tables: [
      breakdown(),
      { key: 'return_reasons', title: 'Top return reasons', uses_group_by: false },
    ],
    definitions: [
      { term: 'review', meaning: 'A quality review decision made in the range (reviewed_at).' },
      {
        term: 'return rate',
        meaning: 'returned / (approved + returned); reassigned decisions are counted apart.',
      },
      {
        term: 'rounds before approval',
        meaning:
          'Average round of the approving reviews (round 1 = approved at the first submission).',
      },
      {
        term: 'linguist',
        meaning: 'The reviewed task’s assignee.',
      },
      {
        term: 'return reason',
        meaning:
          'The reviewer’s reason, grouped by its text (case and spaces ignored); most frequent first.',
      },
    ],
  },
  {
    key: 'revisions',
    title: 'Client revisions',
    group: 'quality',
    description: 'Client revision requests, accepted or declined, and the time to resolve them.',
    uses_range: true,
    filters: ['service', 'organisation'],
    group_by: { options: ['service', 'reason_type', 'day', 'week', 'month'], default: 'service' },
    tables: [breakdown()],
    definitions: [
      { term: 'requested', meaning: 'Revision requests created in the range.' },
      { term: 'accepted', meaning: 'Status in_progress or resolved (staff accepted it).' },
      { term: 'declined', meaning: 'Status rejected.' },
      { term: 'open', meaning: 'Status open (not answered yet).' },
      {
        term: 'resolution time',
        meaning:
          'Hours from the request to resolved_at: redelivery for accepted revisions, the decision for declined ones.',
      },
    ],
  },
  {
    key: 'customers',
    title: 'Customers and enquiries',
    group: 'customers',
    description:
      'New, active and repeat clients, top clients by revenue, enquiry conversion and support tickets.',
    uses_range: true,
    filters: ['currency'],
    group_by: { options: ['month', 'week', 'day'], default: 'month' },
    tables: [
      breakdown(),
      { key: 'top_clients', title: 'Top clients by revenue', uses_group_by: false },
    ],
    definitions: [
      { term: 'new client', meaning: 'A client account created in the range.' },
      { term: 'active client', meaning: 'A client who submitted a project in the range.' },
      {
        term: 'repeat client',
        meaning: 'An active client with two or more submitted projects up to the end of the range.',
      },
      {
        term: 'revenue',
        meaning:
          'Payments confirmed in the range, per organisation (or client without one) and currency.',
      },
      { term: 'enquiry received', meaning: 'An enquiry created in the range, not marked spam.' },
      {
        term: 'converted',
        meaning: 'A received enquiry that became a project (status converted or a project linked).',
      },
      {
        term: 'tickets',
        meaning:
          'Opened = created in the range; closed = resolved_at in the range; first response = hours from creation to first_responded_at (median, tickets opened in the range).',
      },
    ],
  },
  {
    key: 'delivery',
    title: 'Delivery',
    group: 'delivery',
    description:
      'Time from the last approved task to delivery and from delivery to client approval, revisions and files per delivery.',
    uses_range: true,
    filters: [...REQUEST_FILTERS],
    group_by: { options: ['service', 'day', 'week', 'month'], default: 'service' },
    tables: [breakdown()],
    definitions: [
      {
        term: 'delivery',
        meaning:
          'The deliverables of one request published together (same delivered_at), delivered in the range.',
      },
      {
        term: 'approval to delivery',
        meaning: 'Hours from the request’s last task approval before the delivery to the delivery.',
      },
      {
        term: 'delivery to client approval',
        meaning:
          'Hours from the delivery to the client’s approval (deliveries the client approved).',
      },
      {
        term: 'needed a revision',
        meaning: 'The client asked for a revision on one of the delivery’s files.',
      },
    ],
  },
  {
    key: 'system-health',
    title: 'System health',
    group: 'system',
    description:
      'Emails and text messages sent and failed, payment webhook failures, virus scan states, job failures and maintenance changes.',
    uses_range: true,
    filters: [],
    group_by: null,
    tables: [
      { key: 'notifications', title: 'Messages by event', uses_group_by: false },
      { key: 'webhooks', title: 'Payment webhooks', uses_group_by: false },
      { key: 'files', title: 'Files by scan status', uses_group_by: false },
      { key: 'jobs', title: 'Background job failures', uses_group_by: false },
      { key: 'maintenance', title: 'Maintenance mode changes', uses_group_by: false },
    ],
    definitions: [
      {
        term: 'message',
        meaning:
          'An email, SMS or WhatsApp delivery created in the range. Sent = sent or delivered; failed = failed or bounced; queued = not sent yet.',
      },
      {
        term: 'webhook failure',
        meaning: 'A provider callback received in the range with status failed.',
      },
      {
        term: 'files',
        meaning:
          'Uploaded files (complete, not deleted) created in the range, by scan status. Oldest pending is measured now, over every pending file.',
      },
      {
        term: 'job failure',
        meaning:
          'A background job that failed for good, created in the range. pg-boss keeps finished jobs for 1 to 24 hours only, so older failures are not counted.',
      },
      {
        term: 'maintenance change',
        meaning: 'maintenance.enable, maintenance.disable or maintenance.update in the audit log.',
      },
    ],
  },
];

export const REPORTS_BY_KEY: ReadonlyMap<string, ReportDef> = new Map(
  REPORTS.map((r) => [r.key, r]),
);
