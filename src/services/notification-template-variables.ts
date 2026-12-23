/*
 * What each notification template variable means, a sample value for previews and test
 * sends (never real customer data), and which variables a template must use.
 *
 * Allowed in a template: the common variables (name, app_url) and its event's own
 * (NOTIFICATION_EVENTS[event].variables). Required: REQUIRED_VARIABLES, for the email and SMS
 * templates of that event (a link the message is useless without).
 */
import { env } from '../config/env.js';
import { COMMON_VARIABLES, NOTIFICATION_EVENTS, type EventKey } from './notification-events.js';

interface VariableInfo {
  description: string;
  /** A made-up value; links point at the website with obviously fake tokens or ids. */
  sample: string | ((appUrl: string) => string);
}

const SAMPLE_ID = '00000000-0000-4000-8000-000000000000';
const link =
  (path: string) =>
  (appUrl: string): string =>
    `${appUrl}${path}`;

export const VARIABLE_INFO: Record<string, VariableInfo> = {
  name: { description: 'Name of the person receiving the message', sample: 'Chikondi Banda' },
  app_url: { description: 'Address of the website', sample: (appUrl) => appUrl },
  amount: { description: 'Amount, formatted with its currency', sample: 'MWK 125,000.00' },
  approved_by: { description: 'Who approved the delivery', sample: 'Thoko Phiri' },
  assigned_by: { description: 'Staff member who made the assignment', sample: 'Grace Mwale' },
  assignee_name: { description: 'Person the task is assigned to', sample: 'Kondwani Mbewe' },
  category: { description: 'Support ticket category', sample: 'delivery' },
  changed_at: {
    description: 'When the setting changed (Malawi time)',
    sample: '23 Dec 2026, 10:30',
  },
  changed_by: { description: 'Who changed the setting', sample: 'Grace Mwale' },
  client_name: { description: 'Client name', sample: 'Lilongwe Media Ltd' },
  comment_count: { description: 'Number of reviewer comments', sample: '3' },
  conversation_link: {
    description: 'Link to the conversation',
    sample: link(`/messages/${SAMPLE_ID}`),
  },
  currency: { description: 'Currency code (MWK or USD)', sample: 'MWK' },
  deliverable_id: { description: 'Deliverable id', sample: SAMPLE_ID },
  deliverable_link: {
    description: 'Link to the delivered files',
    sample: link(`/deliverables/${SAMPLE_ID}`),
  },
  delivery_message: {
    description: 'Message staff wrote for the delivery',
    sample: 'Your subtitles are ready.',
  },
  due_at: { description: 'Deadline (Malawi time)', sample: '24 Dec 2026, 17:00' },
  due_date: { description: 'Invoice due date', sample: '30 Dec 2026' },
  enquiry_link: {
    description: 'Link to the enquiry',
    sample: link(`/admin/enquiries/${SAMPLE_ID}`),
  },
  enquiry_type: { description: 'Type of website enquiry', sample: 'quote' },
  expected_amount: { description: 'Amount that was due', sample: 'MWK 125,000.00' },
  file_count: { description: 'Number of delivered files', sample: '2' },
  invitation_link: {
    description: 'Link that accepts the invitation (one-time)',
    sample: link('/accept-invite?token=sample-token'),
  },
  invited_by: { description: 'Who sent the invitation', sample: 'Grace Mwale' },
  invoice_link: { description: 'Link to the invoice', sample: link(`/invoices/${SAMPLE_ID}`) },
  invoice_reference: { description: 'Invoice number', sample: 'INV-2026-0042' },
  linguist_name: { description: 'Linguist who did the work', sample: 'Kondwani Mbewe' },
  message: { description: 'Message the client wrote', sample: 'Please lower the price.' },
  method: { description: 'Payment method', sample: 'Airtel Money' },
  payment_link: { description: 'Link to the payment', sample: link(`/payments/${SAMPLE_ID}`) },
  payment_reference: { description: 'Payment reference', sample: 'PAY-2026-0042' },
  pdf_link: { description: 'Link to the invoice PDF', sample: link(`/invoices/${SAMPLE_ID}/pdf`) },
  project_id: { description: 'Project id', sample: SAMPLE_ID },
  project_link: { description: 'Link to the project', sample: link(`/projects/${SAMPLE_ID}`) },
  project_reference: { description: 'Project number', sample: 'PRJ-2026-0042' },
  project_title: { description: 'Project title', sample: 'Radio advert, Chichewa voice-over' },
  provider: { description: 'Payment provider', sample: 'Airtel Money' },
  quote_link: { description: 'Link to the quote', sample: link(`/quotes/${SAMPLE_ID}`) },
  quote_reference: { description: 'Quote number', sample: 'QUO-2026-0042' },
  reason: { description: 'Reason given', sample: 'The amount did not match.' },
  reason_type: { description: 'Kind of revision', sample: 'accuracy' },
  receipt_link: { description: 'Link to the receipt', sample: link(`/payments/${SAMPLE_ID}`) },
  reported_amount: { description: 'Amount the provider reported', sample: 'MWK 120,000.00' },
  request_id: { description: 'Request id', sample: SAMPLE_ID },
  request_link: { description: 'Link to the request', sample: link(`/requests/${SAMPLE_ID}`) },
  request_reference: { description: 'Request number', sample: 'REQ-2026-0042' },
  reset_link: {
    description: 'Link that sets a new password (one-time)',
    sample: link('/reset-password?token=sample-token'),
  },
  revision_id: { description: 'Revision id', sample: SAMPLE_ID },
  sender_name: { description: 'Who sent the message', sample: 'Thoko Phiri' },
  service_name: { description: 'Service name', sample: 'Subtitling' },
  setting_description: {
    description: 'What the setting does',
    sample: 'Bank details for transfers',
  },
  setting_key: { description: 'Setting name', sample: 'payments.bank_details' },
  settings_link: { description: 'Link to the audit log', sample: link('/admin/audit-logs') },
  subject: { description: 'Subject of the message or ticket', sample: 'Cannot download my file' },
  summary: { description: 'What the client asked to change', sample: 'Fix the names in line 12.' },
  task_link: { description: 'Link to the task', sample: link(`/work/tasks/${SAMPLE_ID}`) },
  task_reference: { description: 'Task number', sample: 'TSK-2026-0042' },
  task_type: { description: 'Kind of task', sample: 'translate' },
  ticket_link: { description: 'Link to the ticket', sample: link(`/support/${SAMPLE_ID}`) },
  ticket_reference: { description: 'Ticket number', sample: 'TCK-2026-0042' },
  valid_until: { description: 'Last day the quote can be accepted', sample: '6 Jan 2027' },
  verify_link: {
    description: 'Link that verifies the email address (one-time)',
    sample: link('/verify-email?token=sample-token'),
  },
  version: { description: 'Delivery version number', sample: '2' },
};

/** Variables an event's email and SMS templates must contain. */
export const REQUIRED_VARIABLES: Partial<Record<EventKey, readonly string[]>> = {
  verify_email: ['verify_link'],
  password_reset: ['reset_link'],
  invitation: ['invitation_link'],
};

/** Channels where REQUIRED_VARIABLES apply (in-app messages carry no links). */
export const REQUIRED_VARIABLE_CHANNELS: readonly string[] = ['email', 'sms'];

export function allowedVariables(event: EventKey): string[] {
  return [...COMMON_VARIABLES, ...NOTIFICATION_EVENTS[event].variables];
}

export function requiredVariables(event: EventKey, channel: string): readonly string[] {
  return REQUIRED_VARIABLE_CHANNELS.includes(channel) ? (REQUIRED_VARIABLES[event] ?? []) : [];
}

const appUrl = () => env.APP_URL.replace(/\/$/, '');

function sampleOf(name: string): string {
  const info = VARIABLE_INFO[name];
  if (!info) return `[${name}]`;
  return typeof info.sample === 'function' ? info.sample(appUrl()) : info.sample;
}

/** Every allowed variable of the event with its sample value: preview and test sends. */
export function sampleValues(event: EventKey): Record<string, string> {
  return Object.fromEntries(allowedVariables(event).map((v) => [v, sampleOf(v)]));
}

/** [{ name, required, description, sample }] for an event (and channel, for required). */
export function describeVariables(event: EventKey, channel?: string) {
  const required = new Set(
    channel ? requiredVariables(event, channel) : (REQUIRED_VARIABLES[event] ?? []),
  );
  return allowedVariables(event).map((name) => ({
    name,
    required: required.has(name),
    description: VARIABLE_INFO[name]?.description ?? name,
    sample: sampleOf(name),
  }));
}
