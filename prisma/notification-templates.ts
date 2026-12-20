/**
 * The English notification templates (content) and an idempotent seeder. Used by
 * prisma/seed-templates.ts (npm run db:seed:templates) and by the tests.
 */
import type { PrismaClient } from '@prisma/client';
import {
  COMMON_VARIABLES,
  NOTIFICATION_EVENTS,
  type EventKey,
} from '../src/services/notification-events.js';
import { templateVariables } from '../src/services/template.service.js';

type Channel = 'email' | 'in_app' | 'sms';

export interface SeedTemplate {
  code: EventKey;
  channel: Channel;
  subject: string | null;
  body: string;
  /** Template version (default 1). A changed text gets the next version, which wins. */
  version: number;
}

const p = (text: string) => `<p>${text}</p>`;
const button = (href: string, label: string) => p(`<a href="{{${href}}}">${label}</a>`);
const signOff = p('Thank you,<br>The Malawi Language Services team');

/** Email (HTML body), in-app (title + short text) and SMS (one short line) per event. */
/** sms is left out for events that are not worth a text message. */
/**
 * version: 1 unless a text changed after it was first seeded; the seeder then adds the new
 * version (the highest active version is used), so existing databases get the change too.
 */
const CONTENT: Record<
  EventKey,
  { subject: string; email: string; inApp: string; sms?: string; version?: number }
> = {
  verify_email: {
    subject: 'Please verify your email address',
    email:
      p('Hi {{name}},') +
      p('Thanks for signing up. Please confirm this is your email address:') +
      button('verify_link', 'Verify my email address') +
      p('The link works for 24 hours. If you did not sign up, you can ignore this email.') +
      signOff,
    inApp: 'Please verify your email address.',
    sms: 'Verify your email: {{verify_link}}',
  },
  password_reset: {
    subject: 'Reset your password',
    email:
      p('Hi {{name}},') +
      p('We received a request to reset your password. Choose a new one here:') +
      button('reset_link', 'Reset my password') +
      p(
        'The link works for 1 hour. If you did not ask for this, ignore this email; your password stays the same.',
      ) +
      signOff,
    inApp: 'A password reset was requested.',
    sms: 'Reset your password: {{reset_link}} (ignore if you did not ask)',
  },
  invitation: {
    subject: 'You are invited to Malawi Language Services',
    email:
      p('Hi {{name}},') +
      p('{{invited_by}} has invited you to join Malawi Language Services.') +
      button('invitation_link', 'Accept the invitation') +
      p('If you were not expecting this, you can ignore this email.') +
      signOff,
    inApp: '{{invited_by}} invited you.',
    sms: '{{invited_by}} invited you to Malawi Language Services: {{invitation_link}}',
  },
  project_submitted: {
    subject: 'We received your project {{project_reference}}',
    email:
      p('Hi {{name}},') +
      p(
        'Thank you. We received your project <strong>{{project_title}}</strong> ({{project_reference}}).',
      ) +
      p('Our team will review it and send you a quote soon.') +
      button('project_link', 'View your project') +
      signOff,
    inApp: 'Project {{project_reference}} was submitted. We will send you a quote soon.',
    sms: 'We received your project {{project_reference}}. We will send a quote soon.',
  },
  project_submitted_staff: {
    subject: 'New project {{project_reference}} to review',
    email:
      p('Hi {{name}},') +
      p(
        '{{client_name}} submitted the project <strong>{{project_title}}</strong> ({{project_reference}}). It is waiting for review.',
      ) +
      button('project_link', 'Open the project'),
    inApp: '{{client_name}} submitted {{project_reference}}: {{project_title}}.',
    sms: 'New project {{project_reference}} from {{client_name}} to review.',
  },
  quote_request_received: {
    subject: 'Custom quote requested for {{project_reference}}',
    email:
      p('Hi {{name}},') +
      p(
        '{{client_name}} asked for a custom quote for <strong>{{project_title}}</strong> ({{project_reference}}). The request is in the enquiries list.',
      ) +
      button('project_link', 'Open the project'),
    inApp: '{{client_name}} asked for a custom quote for {{project_reference}}.',
    sms: 'Custom quote requested for {{project_reference}} by {{client_name}}.',
  },
  new_enquiry: {
    subject: 'New {{enquiry_type}} enquiry',
    email:
      p('Hi {{name}},') +
      p('A new {{enquiry_type}} enquiry arrived from the website.') +
      button('enquiry_link', 'Open the enquiry'),
    inApp: 'A new {{enquiry_type}} enquiry arrived from the website.',
    sms: 'New {{enquiry_type}} enquiry from the website.',
  },
  quote_accepted: {
    subject: 'Quote {{quote_reference}} accepted',
    email:
      p('Hi {{name}},') +
      p(
        'The client accepted quote {{quote_reference}} for project {{project_reference}} ({{amount}} {{currency}}). The invoice has been issued.',
      ) +
      button('project_link', 'Open the project'),
    inApp:
      'Quote {{quote_reference}} ({{project_reference}}) was accepted: {{amount}} {{currency}}.',
    sms: 'Quote {{quote_reference}} for {{project_reference}} accepted ({{amount}} {{currency}}).',
  },
  quote_declined: {
    subject: 'Quote {{quote_reference}} declined',
    email:
      p('Hi {{name}},') +
      p('The client declined quote {{quote_reference}} for project {{project_reference}}.') +
      p('Reason: {{reason}}') +
      p('The project is back in review, ready for a new quote.') +
      button('project_link', 'Open the project'),
    inApp: 'Quote {{quote_reference}} ({{project_reference}}) was declined: {{reason}}',
    sms: 'Quote {{quote_reference}} for {{project_reference}} declined.',
  },
  quote_changes_requested: {
    subject: 'Changes requested to quote {{quote_reference}}',
    email:
      p('Hi {{name}},') +
      p('{{client_name}} asked for changes to quote {{quote_reference}} for project {{project_reference}}:') +
      p('{{message}}') +
      p('The quote is still open. Send a revised quote, or reply in the project messages.') +
      button('project_link', 'Open the project'),
    inApp: '{{client_name}} asked for changes to quote {{quote_reference}} ({{project_reference}}): {{message}}',
    sms: 'Changes requested to quote {{quote_reference}} for {{project_reference}}.',
  },
  quote_sent: {
    subject: 'Your quote {{quote_reference}} is ready',
    email:
      p('Hi {{name}},') +
      p(
        'Your quote for <strong>{{project_title}}</strong> ({{project_reference}}) is ready: {{amount}} {{currency}}.',
      ) +
      p(
        'It is valid until {{valid_until}}. You can accept it or ask us questions from the portal.',
      ) +
      button('quote_link', 'View your quote') +
      signOff,
    inApp:
      'Quote {{quote_reference}} for {{project_reference}} is ready: {{amount}} {{currency}}, valid until {{valid_until}}.',
    sms: 'Your quote {{quote_reference}} ({{amount}} {{currency}}) is ready: {{quote_link}}',
  },
  task_assigned: {
    subject: 'New task {{task_reference}}: {{task_type}}',
    email:
      p('Hi {{name}},') +
      p(
        '{{assigned_by}} assigned you task {{task_reference}} ({{task_type}}) for {{request_reference}}, {{service_name}}.',
      ) +
      p('Due: {{due_at}}') +
      button('task_link', 'Open the task') +
      signOff,
    inApp:
      'Task {{task_reference}} ({{task_type}}, {{request_reference}}) is yours. Due: {{due_at}}.',
    sms: 'New task {{task_reference}} ({{task_type}}), due {{due_at}}: {{task_link}}',
  },
  task_unassigned: {
    subject: 'Task {{task_reference}} was reassigned',
    email:
      p('Hi {{name}},') +
      p(
        'Task {{task_reference}} ({{task_type}}) for {{request_reference}}, {{service_name}}, has been given to someone else. You do not need to work on it any more.',
      ) +
      signOff,
    inApp:
      'Task {{task_reference}} ({{task_type}}) was reassigned. You no longer need to work on it.',
  },
  task_submitted: {
    subject: 'Task {{task_reference}} submitted for review',
    email:
      p('Hi {{name}},') +
      p(
        '{{linguist_name}} submitted task {{task_reference}} ({{task_type}}) for {{request_reference}}, {{service_name}}. It is ready for review.',
      ) +
      button('task_link', 'Review the task') +
      signOff,
    inApp:
      '{{linguist_name}} submitted {{task_reference}} ({{task_type}}, {{request_reference}}) for review.',
  },
  task_returned: {
    subject: 'Changes requested on task {{task_reference}}',
    email:
      p('Hi {{name}},') +
      p(
        'A reviewer returned task {{task_reference}} ({{task_type}}) for {{request_reference}}, {{service_name}}, and asked for changes.',
      ) +
      p('Reason: {{reason}}') +
      p('Comments on lines: {{comment_count}}. You can see them next to the lines in the task.') +
      button('task_link', 'Open the task') +
      signOff,
    inApp:
      'Changes requested on {{task_reference}} ({{task_type}}): {{reason}} ({{comment_count}} line comments)',
  },
  task_approved: {
    subject: 'Task {{task_reference}} approved',
    email:
      p('Hi {{name}},') +
      p(
        'A reviewer approved task {{task_reference}} ({{task_type}}) for {{request_reference}}, {{service_name}}. Thank you for your work.',
      ) +
      button('task_link', 'Open the task') +
      signOff,
    inApp: 'Task {{task_reference}} ({{task_type}}, {{request_reference}}) was approved.',
  },
  task_unblocked: {
    subject: 'Task {{task_reference}} can start',
    email:
      p('Hi {{name}},') +
      p(
        'The earlier steps of {{request_reference}} ({{service_name}}) are finished: you can now start task {{task_reference}} ({{task_type}}).',
      ) +
      button('task_link', 'Open the task') +
      signOff,
    inApp: 'You can now start task {{task_reference}} ({{task_type}}, {{request_reference}}).',
  },
  work_started: {
    subject: 'Work has started on {{project_reference}}',
    email:
      p('Hi {{name}},') +
      p(
        'Good news: our team has started work on {{request_reference}} ({{service_name}}) in your project {{project_reference}}, {{project_title}}.',
      ) +
      p('We will let you know as soon as it is ready.') +
      button('project_link', 'View your project') +
      signOff,
    inApp: 'Work has started on {{request_reference}} ({{service_name}}) in {{project_reference}}.',
  },
  request_assigned: {
    subject: '{{request_reference}} assigned to you',
    email:
      p('Hi {{name}},') +
      p(
        '{{assigned_by}} assigned {{request_reference}} ({{service_name}}) to you. Project {{project_reference}}: {{project_title}}, for {{client_name}}.',
      ) +
      button('request_link', 'Open the request'),
    inApp: '{{request_reference}} ({{service_name}}, {{project_reference}}) was assigned to you.',
  },
  project_officer_assigned: {
    subject: '{{project_reference}} assigned to you',
    email:
      p('Hi {{name}},') +
      p(
        '{{assigned_by}} made you a responsible officer for project {{project_reference}}: {{project_title}}, for {{client_name}}.',
      ) +
      button('project_link', 'Open the project'),
    inApp: 'You are now an officer of {{project_reference}} ({{project_title}}).',
  },
  quote_expired: {
    subject: 'Quote {{quote_reference}} expired',
    email:
      p('Hi {{name}},') +
      p(
        'Quote {{quote_reference}} for project {{project_reference}} expired before the client answered. The project is back in review.',
      ) +
      button('project_link', 'Open the project'),
    inApp:
      'Quote {{quote_reference}} ({{project_reference}}) expired. The project is back in review.',
    sms: 'Quote {{quote_reference}} for {{project_reference}} expired.',
  },
  payment_confirmed: {
    subject: 'Payment received: {{amount}} {{currency}}',
    email:
      p('Hi {{name}},') +
      p(
        'Thank you. We received your payment of <strong>{{amount}} {{currency}}</strong> for invoice {{invoice_reference}} (payment {{payment_reference}}).',
      ) +
      p('Your work is now in the queue.') +
      button('receipt_link', 'View and download your receipt') +
      signOff,
    inApp: 'We received {{amount}} {{currency}} for invoice {{invoice_reference}}. Thank you.',
    sms: 'Payment of {{amount}} {{currency}} received for {{invoice_reference}}. Thank you.',
  },
  payment_confirmed_staff: {
    subject: 'Payment {{payment_reference}} received',
    email:
      p('Hi {{name}},') +
      p(
        '{{client_name}} paid {{amount}} {{currency}} by {{method}} for invoice {{invoice_reference}} (payment {{payment_reference}}).',
      ),
    inApp: '{{client_name}} paid {{amount}} {{currency}} for {{invoice_reference}}.',
    sms: 'Payment {{payment_reference}}: {{amount}} {{currency}} from {{client_name}}.',
  },
  payment_failed: {
    subject: 'Your payment was not completed',
    email:
      p('Hi {{name}},') +
      p(
        'Your payment {{payment_reference}} of {{amount}} {{currency}} for invoice {{invoice_reference}} was not completed.',
      ) +
      p('Reason: {{reason}}') +
      p('No money was taken for this attempt. You can try again from your invoice.') +
      button('invoice_link', 'Go to the invoice') +
      signOff,
    inApp: 'Payment {{payment_reference}} was not completed: {{reason}}',
    sms: 'Payment {{payment_reference}} ({{amount}} {{currency}}) was not completed. Please try again.',
  },
  payment_proof_rejected: {
    subject: 'We could not accept your bank transfer proof',
    email:
      p('Hi {{name}},') +
      p(
        'We could not accept the proof you sent for payment {{payment_reference}} ({{amount}} {{currency}}, invoice {{invoice_reference}}).',
      ) +
      p('Reason: {{reason}}') +
      p('The payment is still open: please upload a clearer or corrected proof.') +
      button('payment_link', 'Upload a new proof') +
      signOff,
    inApp: 'Your proof for {{payment_reference}} was not accepted: {{reason}}',
    sms: 'Your bank transfer proof for {{payment_reference}} was not accepted. Please upload a new one.',
  },
  invoice_sent: {
    subject: 'Invoice {{invoice_reference}} for {{project_reference}}',
    email:
      p('Hi {{name}},') +
      p(
        'Here is invoice {{invoice_reference}} for your project {{project_reference}}, {{project_title}}: {{amount}} {{currency}}, due on {{due_date}}.',
      ) +
      button('invoice_link', 'View and pay the invoice') +
      button('pdf_link', 'Download the PDF') +
      signOff,
    inApp: 'Invoice {{invoice_reference}}: {{amount}} {{currency}}, due {{due_date}}.',
    sms: 'Invoice {{invoice_reference}}: {{amount}} {{currency}}, due {{due_date}}.',
  },
  payment_amount_mismatch: {
    subject: 'Check payment {{payment_reference}}: amount does not match',
    email:
      p('Hi {{name}},') +
      p(
        '{{provider}} reported {{reported_amount}} for payment {{payment_reference}} (invoice {{invoice_reference}}), but {{expected_amount}} was expected. The payment was NOT confirmed.',
      ) +
      p('Check the payment with the provider before confirming it by hand.') +
      button('payment_link', 'Open the payment'),
    inApp:
      'Payment {{payment_reference}}: {{provider}} reported {{reported_amount}}, expected {{expected_amount}}. Not confirmed; please check.',
    sms: 'Payment {{payment_reference}}: amount does not match. Not confirmed; please check.',
  },
  task_overdue: {
    subject: 'Task {{task_reference}} is overdue',
    email:
      p('Hi {{name}},') +
      p(
        'Task {{task_reference}} ({{task_type}}) for {{request_reference}}, {{service_name}}, assigned to {{assignee_name}}, was due on {{due_at}} and is not submitted yet.',
      ) +
      button('task_link', 'Open the task') +
      signOff,
    inApp: 'Task {{task_reference}} ({{request_reference}}) was due on {{due_at}} and is overdue.',
  },
  payment_proof_submitted: {
    subject: 'Bank transfer proof for {{payment_reference}}',
    email:
      p('Hi {{name}},') +
      p(
        '{{client_name}} uploaded proof of a bank transfer of {{amount}} {{currency}} for invoice {{invoice_reference}} (payment {{payment_reference}}). Please check it.',
      ),
    inApp:
      '{{client_name}} sent bank transfer proof for {{payment_reference}} ({{amount}} {{currency}}).',
    sms: 'Bank transfer proof for {{payment_reference}} to review.',
  },
  deliverable_ready: {
    subject: 'Your files are ready: {{project_reference}}',
    email:
      p('Hi {{name}},') +
      p(
        'Good news: the work on <strong>{{project_title}}</strong> ({{request_reference}}, version {{version}}) is ready.',
      ) +
      p('{{delivery_message}}') +
      p('Please review it. You can approve it or ask for changes from your project page.') +
      button('deliverable_link', 'Review your files') +
      signOff,
    inApp:
      'Version {{version}} of {{request_reference}} ({{project_reference}}) is ready to review. {{delivery_message}}',
    // v2 (Prompt B6): the staff member's message to the client.
    version: 2,
    sms: 'Your files for {{project_reference}} are ready: {{deliverable_link}}',
  },
  deliverable_approved: {
    subject: '{{request_reference}} approved',
    email:
      p('Hi {{name}},') +
      p(
        'Version {{version}} of {{request_reference}} (project {{project_reference}}, {{client_name}}) was approved {{approved_by}}. The request is completed.',
      ) +
      button('request_link', 'Open the request'),
    inApp: 'Version {{version}} of {{request_reference}} was approved {{approved_by}}.',
    // v2 (Prompt B6): links to the request instead of the project.
    version: 2,
  },
  revision_requested: {
    subject: 'Revision requested on {{request_reference}}',
    email:
      p('Hi {{name}},') +
      p(
        '{{client_name}} asked for a revision of version {{version}} of {{request_reference}} (project {{project_reference}}).',
      ) +
      p('Type: {{reason_type}}') +
      p('Summary: {{summary}}') +
      button('request_link', 'Open the request'),
    inApp: '{{client_name}} asked for a revision of {{request_reference}}: {{summary}}',
    // v2 (Prompt B6): links to the request instead of the project.
    version: 2,
  },
  revision_declined: {
    subject: 'About your revision request for {{request_reference}}',
    email:
      p('Hi {{name}},') +
      p(
        'We looked at your revision request for version {{version}} of {{request_reference}} (project {{project_reference}}) and could not accept it.',
      ) +
      p('Reason: {{reason}}') +
      p(
        'The delivered files stay available. You can approve them, or reply to us from your project page if you have questions.',
      ) +
      button('deliverable_link', 'Review your files') +
      signOff,
    inApp: 'Your revision request for {{request_reference}} was declined: {{reason}}',
  },
  new_message: {
    subject: 'New message: {{subject}}',
    email:
      p('Hi {{name}},') +
      p('{{sender_name}} sent you a message about <strong>{{subject}}</strong>.') +
      button('conversation_link', 'Read and reply') +
      signOff,
    inApp: '{{sender_name}} sent a message about {{subject}}.',
  },
  ticket_created: {
    subject: 'New support ticket {{ticket_reference}}: {{subject}}',
    email:
      p('Hi {{name}},') +
      p('{{client_name}} opened a {{category}} support ticket: <strong>{{subject}}</strong>.') +
      button('ticket_link', 'Open the ticket'),
    inApp: '{{client_name}} opened ticket {{ticket_reference}}: {{subject}}',
  },
  ticket_reply: {
    subject: 'Reply on {{ticket_reference}}: {{subject}}',
    email:
      p('Hi {{name}},') +
      p('{{client_name}} replied on ticket {{ticket_reference}} (<strong>{{subject}}</strong>).') +
      button('ticket_link', 'Open the ticket'),
    inApp: '{{client_name}} replied on ticket {{ticket_reference}}.',
  },
  critical_setting_changed: {
    subject: 'Setting changed: {{setting_key}}',
    email:
      p('Hi {{name}},') +
      p(
        '{{changed_by}} changed the setting <strong>{{setting_key}}</strong> ({{setting_description}}) on {{changed_at}}.',
      ) +
      p(
        'If you did not expect this change, check it now: the before and after values are in the audit log.',
      ) +
      button('settings_link', 'Open the audit log'),
    inApp: '{{changed_by}} changed {{setting_key}}. Check the audit log if you did not expect it.',
  },
};

export function templatesToSeed(): SeedTemplate[] {
  return (Object.keys(CONTENT) as EventKey[]).flatMap((code) => {
    const c = CONTENT[code];
    return [
      { code, channel: 'email' as const, subject: c.subject, body: c.email, version: c.version ?? 1 },
      {
        code,
        channel: 'in_app' as const,
        subject: NOTIFICATION_EVENTS[code].title,
        body: c.inApp,
        version: c.version ?? 1,
      },
      ...(c.sms
        ? [{ code, channel: 'sms' as const, subject: null, body: c.sms, version: c.version ?? 1 }]
        : []),
    ];
  });
}

/** Every template may only use the common variables and its event's own. */
export function checkVariables(templates: readonly SeedTemplate[]): void {
  for (const t of templates) {
    const allowed = new Set<string>([
      ...COMMON_VARIABLES,
      ...NOTIFICATION_EVENTS[t.code].variables,
    ]);
    const used = templateVariables(`${t.subject ?? ''} ${t.body}`);
    const unknown = used.filter((v) => !allowed.has(v));
    if (unknown.length) {
      throw new Error(`${t.code} (${t.channel}) uses unknown variables: ${unknown.join(', ')}`);
    }
  }
}

/**
 * Adds the English templates that are missing (code, channel, language en, version).
 * Existing rows are left exactly as they are. Returns how many were added.
 */
export async function seedNotificationTemplates(
  prisma: PrismaClient,
): Promise<{ added: number; total: number }> {
  const templates = templatesToSeed();
  checkVariables(templates);
  const english = await prisma.languages.findUnique({
    where: { code: 'en' },
    select: { id: true },
  });
  if (!english) throw new Error('Language "en" not found; run the schema seed first.');

  let added = 0;
  for (const t of templates) {
    const variables = templateVariables(`${t.subject ?? ''} ${t.body}`);
    const key = { code: t.code, channel: t.channel, language_id: english.id, version: t.version };
    const existing = await prisma.notification_templates.findUnique({
      where: { code_channel_language_id_version: key },
      select: { id: true },
    });
    if (existing) continue;
    await prisma.notification_templates.create({
      data: { ...key, subject: t.subject, body: t.body, variables, is_active: true },
    });
    added += 1;
  }
  return { added, total: templates.length };
}
