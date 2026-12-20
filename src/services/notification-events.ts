/*
 * Notification events: the template code (notification_templates.code and
 * notifications.event_type), whether it is an account/security message, and the English
 * in-app title used when no in_app template exists. Staff alerts have their own code
 * (suffix "_staff" where the client gets a message for the same event).
 * prisma/seed-templates.ts seeds English templates for every code here.
 */

export interface EventDefinition {
  /**
   * Account and security messages: always sent by email (preferences do not apply), never
   * an in-app row, and never stored with their links.
   */
  account?: boolean;
  /** Account messages only: sent by SMS when the recipient has no email address. */
  smsWithoutEmail?: boolean;
  /** Who receives it, for documentation and the seed. */
  audience: 'client' | 'staff' | 'any';
  /** Fallback in-app title (English) when no in_app template exists. */
  title: string;
  /** Variables the templates may use (besides the common ones: name, app_url). */
  variables: readonly string[];
}

export const NOTIFICATION_EVENTS = {
  verify_email: {
    account: true,
    audience: 'any',
    title: 'Verify your email address',
    variables: ['verify_link'],
  },
  password_reset: {
    account: true,
    audience: 'any',
    title: 'Reset your password',
    variables: ['reset_link'],
  },
  invitation: {
    account: true,
    smsWithoutEmail: true,
    audience: 'any',
    title: 'You have been invited',
    variables: ['invitation_link', 'invited_by'],
  },
  project_submitted: {
    audience: 'client',
    title: 'We received your project',
    variables: ['project_reference', 'project_title', 'project_link'],
  },
  project_submitted_staff: {
    audience: 'staff',
    title: 'New project submitted',
    variables: ['project_reference', 'project_title', 'project_link', 'client_name'],
  },
  quote_request_received: {
    audience: 'staff',
    title: 'Custom quote requested',
    variables: ['project_reference', 'project_title', 'project_link', 'client_name'],
  },
  new_enquiry: {
    audience: 'staff',
    title: 'New enquiry from the website',
    variables: ['enquiry_type', 'enquiry_link'],
  },
  quote_accepted: {
    audience: 'staff',
    title: 'Quote accepted',
    variables: ['quote_reference', 'project_reference', 'project_link', 'amount', 'currency'],
  },
  quote_declined: {
    audience: 'staff',
    title: 'Quote declined',
    variables: ['quote_reference', 'project_reference', 'project_link', 'reason'],
  },
  quote_changes_requested: {
    audience: 'staff',
    title: 'Changes requested to a quote',
    variables: [
      'quote_reference',
      'project_reference',
      'project_link',
      'client_name',
      'message',
    ],
  },
  quote_expired: {
    audience: 'staff',
    title: 'Quote expired',
    variables: ['quote_reference', 'project_reference', 'project_link'],
  },
  payment_confirmed: {
    audience: 'client',
    title: 'Payment received',
    variables: ['payment_reference', 'invoice_reference', 'amount', 'currency', 'receipt_link'],
  },
  payment_confirmed_staff: {
    audience: 'staff',
    title: 'Payment received',
    variables: [
      'payment_reference',
      'invoice_reference',
      'amount',
      'currency',
      'method',
      'client_name',
    ],
  },
  payment_failed: {
    audience: 'client',
    title: 'Payment not completed',
    variables: [
      'payment_reference',
      'invoice_reference',
      'amount',
      'currency',
      'reason',
      'invoice_link',
    ],
  },
  payment_proof_rejected: {
    audience: 'client',
    title: 'Bank transfer proof not accepted',
    variables: [
      'payment_reference',
      'invoice_reference',
      'amount',
      'currency',
      'reason',
      'payment_link',
    ],
  },
  invoice_sent: {
    audience: 'client',
    title: 'New invoice',
    variables: [
      'invoice_reference',
      'project_reference',
      'project_title',
      'amount',
      'currency',
      'due_date',
      'invoice_link',
      'pdf_link',
    ],
  },
  payment_amount_mismatch: {
    audience: 'staff',
    title: 'Payment amount does not match',
    variables: [
      'payment_reference',
      'invoice_reference',
      'provider',
      'expected_amount',
      'reported_amount',
      'payment_link',
    ],
  },
  task_overdue: {
    audience: 'any',
    title: 'A task is overdue',
    variables: [
      'task_reference',
      'task_type',
      'request_reference',
      'service_name',
      'due_at',
      'assignee_name',
      'task_link',
    ],
  },
  payment_proof_submitted: {
    audience: 'staff',
    title: 'Bank transfer proof to review',
    variables: ['payment_reference', 'invoice_reference', 'amount', 'currency', 'client_name'],
  },
  deliverable_ready: {
    audience: 'client',
    title: 'Your files are ready',
    variables: [
      'project_reference',
      'project_title',
      'request_reference',
      'version',
      'deliverable_link',
      'delivery_message',
      'file_count',
    ],
  },
  deliverable_approved: {
    audience: 'staff',
    title: 'Deliverable approved',
    variables: [
      'project_reference',
      'request_reference',
      'version',
      'approved_by',
      'client_name',
      'project_link',
      'request_link',
      'request_id',
      'project_id',
      'deliverable_id',
    ],
  },
  revision_requested: {
    audience: 'staff',
    title: 'Revision requested',
    variables: [
      'project_reference',
      'request_reference',
      'version',
      'reason_type',
      'summary',
      'client_name',
      'project_link',
      'request_link',
      'request_id',
      'project_id',
      'revision_id',
    ],
  },
  revision_declined: {
    audience: 'client',
    title: 'Your revision request was declined',
    variables: ['project_reference', 'request_reference', 'version', 'reason', 'deliverable_link'],
  },
  new_message: {
    audience: 'any',
    title: 'New message',
    variables: ['sender_name', 'subject', 'conversation_link'],
  },
  ticket_created: {
    audience: 'staff',
    title: 'New support ticket',
    variables: ['ticket_reference', 'subject', 'category', 'client_name', 'ticket_link'],
  },
  ticket_reply: {
    audience: 'staff',
    title: 'Reply on a support ticket',
    variables: ['ticket_reference', 'subject', 'client_name', 'ticket_link'],
  },
  /** To every active super admin when a setting marked alertSuperAdmins changes. */
  critical_setting_changed: {
    audience: 'staff',
    title: 'An important setting was changed',
    variables: ['setting_key', 'setting_description', 'changed_by', 'changed_at', 'settings_link'],
  },
  quote_sent: {
    audience: 'client',
    title: 'Your quote is ready',
    variables: [
      'quote_reference',
      'project_reference',
      'project_title',
      'amount',
      'currency',
      'valid_until',
      'quote_link',
    ],
  },
  task_assigned: {
    audience: 'any',
    title: 'New task assigned to you',
    variables: [
      'task_reference',
      'task_type',
      'request_reference',
      'service_name',
      'due_at',
      'assigned_by',
      'task_link',
    ],
  },
  task_unassigned: {
    audience: 'any',
    title: 'A task was reassigned',
    variables: ['task_reference', 'task_type', 'request_reference', 'service_name'],
  },
  task_submitted: {
    audience: 'staff',
    title: 'Task submitted for review',
    variables: [
      'task_reference',
      'task_type',
      'request_reference',
      'service_name',
      'linguist_name',
      'task_link',
    ],
  },
  /** To the linguist (assignee) when a reviewer returns their submitted work. */
  task_returned: {
    audience: 'any',
    title: 'Changes requested on your task',
    variables: [
      'task_reference',
      'task_type',
      'request_reference',
      'service_name',
      'reason',
      'comment_count',
      'task_link',
    ],
  },
  /** To the linguist (assignee) when a reviewer approves their submitted work. */
  task_approved: {
    audience: 'any',
    title: 'Your task was approved',
    variables: ['task_reference', 'task_type', 'request_reference', 'service_name', 'task_link'],
  },
  /** To the assignee of a queued task whose earlier steps are now all finished. */
  task_unblocked: {
    audience: 'any',
    title: 'Your task can start',
    variables: ['task_reference', 'task_type', 'request_reference', 'service_name', 'task_link'],
  },
  work_started: {
    audience: 'client',
    title: 'Work has started on your order',
    variables: [
      'project_reference',
      'project_title',
      'request_reference',
      'service_name',
      'project_link',
    ],
  },
  request_assigned: {
    audience: 'staff',
    title: 'Request assigned to you',
    variables: [
      'request_reference',
      'project_reference',
      'project_title',
      'service_name',
      'client_name',
      'assigned_by',
      'request_link',
    ],
  },
  /** To an officer an admin made responsible for a project (Prompt B8). */
  project_officer_assigned: {
    audience: 'staff',
    title: 'Project assigned to you',
    variables: ['project_reference', 'project_title', 'client_name', 'assigned_by', 'project_link'],
  },
} as const satisfies Record<string, EventDefinition>;

export type EventKey = keyof typeof NOTIFICATION_EVENTS;

/** Variables every template may use. */
export const COMMON_VARIABLES = ['name', 'app_url'] as const;

export function isEventKey(value: string): value is EventKey {
  return Object.hasOwn(NOTIFICATION_EVENTS, value);
}

/** Staff permission for each staff alert (any scope; staff users only). */
export const STAFF_ALERT_PERMISSIONS = {
  project_submitted_staff: 'requests:assign',
  quote_request_received: 'quotes:create',
  new_enquiry: 'support:view',
  quote_accepted: 'quotes:view',
  quote_declined: 'quotes:view',
  quote_changes_requested: 'quotes:create',
  quote_expired: 'quotes:create',
  payment_confirmed_staff: 'finance:view',
  payment_proof_submitted: 'finance:confirm_payment',
  payment_amount_mismatch: 'finance:confirm_payment',
  deliverable_approved: 'tasks:assign',
  revision_requested: 'tasks:assign',
  ticket_created: 'support:view',
  ticket_reply: 'support:view',
  // Sent to staff with quality:review or tasks:edit whose scope includes the task
  // (notificationService.notifyTaskSubmitted); this entry is the first of the two.
  task_submitted: 'quality:review',
} as const satisfies Partial<Record<EventKey, string>>;
