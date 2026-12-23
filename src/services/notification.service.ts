/**
 * Notification service: in-app notifications plus email, SMS and WhatsApp deliveries.
 *
 * notify() picks each channel's template in the user's language (English fallback), writes an
 * in-app row and one notification_deliveries row per external channel (status "queued"), and
 * queues a job per delivery. The job (src/jobs/processors/send-*.ts) renders and sends.
 *
 * Rules:
 *  - in_app always, except account/security events (verify_email, password_reset,
 *    invitation), which never create an in-app row.
 *  - email / sms / whatsapp only if the user has the address, the channel is not switched off
 *    in notification_preferences (no row = on) and a template exists. Account events always
 *    go by email, whatever the preferences.
 *  - Rendered bodies and one-time links are never stored or logged: links travel only in the
 *    transient job data.
 *  - Notifying never breaks the request that triggered it: the exported helpers run in the
 *    background, catch every error and log it without personal data.
 */
import { env } from '../config/env.js';
import { formatDate } from '../common/dates.js';
import { formatMoney } from '../common/money.js';
import { enqueue, QUEUES, type QueueName } from '../jobs/queues.js';
import { logger } from '../lib/logger.js';
import {
  NOTIFICATION_EVENTS,
  STAFF_ALERT_PERMISSIONS,
  type EventDefinition,
  type EventKey,
} from './notification-events.js';
import { notificationRepository, type Channel } from './notification.repository.js';
import { renderTemplate, TemplateError } from './template.service.js';

type Variables = Record<string, string | number | null | undefined>;

export interface NotifyInput {
  /** The user to notify. Leave out for someone without an account (invitation). */
  userId?: string | null;
  /** Address details that override (or replace) the user's: e.g. the email being verified. */
  recipient?: { email?: string | null; phone?: string | null; name?: string; language?: string };
  eventKey: EventKey;
  data?: Variables;
  /** What the notification is about (notifications.entity_type / entity_id). */
  entity?: { type: string; id: string } | null;
  /** Limits the external channels (e.g. [] for in-app only). Default: all of them. */
  externalChannels?: readonly ('email' | 'sms' | 'whatsapp')[];
}

export interface NotifyResult {
  notificationId: string | null;
  deliveries: { id: string; channel: Channel }[];
}

const EXTERNAL_CHANNELS = ['email', 'sms', 'whatsapp'] as const;
const QUEUE_FOR: Record<(typeof EXTERNAL_CHANNELS)[number], QueueName> = {
  email: QUEUES.sendEmail,
  sms: QUEUES.sendSms,
  whatsapp: QUEUES.sendWhatsapp,
};

const appUrl = () => env.APP_URL.replace(/\/$/, '');
const appLink = (path: string) => `${appUrl()}${path}`;
const tokenLink = (path: string, token: string) =>
  `${appUrl()}${path}?token=${encodeURIComponent(token)}`;

/** Error text safe for logs and the delivery row: no one-time tokens, limited length. */
export function safeErrorMessage(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return message.replace(/token=[^&\s"']+/gi, 'token=[redacted]').slice(0, 500);
}

function toVariables(data: Variables): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(data)) {
    if (value !== undefined) out[key] = value === null ? '' : String(value);
  }
  return out;
}

type TemplateRow = Awaited<ReturnType<typeof notificationRepository.findTemplates>>[number];

/**
 * The template for a channel: the user's language first, then English. Per language only the
 * highest version counts; when staff switched it off, the next language is tried (an inactive
 * Chichewa version falls back to English; an inactive English one sends nothing).
 */
function pickTemplate(
  templates: readonly TemplateRow[],
  channel: Channel,
  languageOrder: readonly string[],
): TemplateRow | null {
  for (const languageId of languageOrder) {
    // templates come highest version first.
    const current = templates.find((t) => t.channel === channel && t.language_id === languageId);
    if (current?.is_active) return current;
  }
  return null;
}

/** In-app title and body; the English fallback title when the template is missing or broken. */
function inAppContent(
  eventKey: EventKey,
  template: TemplateRow | null,
  variables: Record<string, string>,
): { title: string; body: string | null } {
  const fallback = { title: NOTIFICATION_EVENTS[eventKey].title, body: null };
  if (!template) return fallback;
  try {
    return {
      title: renderTemplate(template.subject ?? fallback.title, variables).slice(0, 200),
      body: renderTemplate(template.body, variables),
    };
  } catch (err) {
    if (!(err instanceof TemplateError)) throw err;
    logger.warn(
      {
        event: 'notification.template_error',
        template: eventKey,
        channel: 'in_app',
        error: err.message,
      },
      'In-app template could not be rendered; using the default title',
    );
    return fallback;
  }
}

/**
 * Creates the in-app notification and the deliveries for one recipient, and queues the jobs.
 * Throws on database errors; callers that must not fail use the background helpers below.
 */
export async function notify(input: NotifyInput): Promise<NotifyResult> {
  const definition: EventDefinition = NOTIFICATION_EVENTS[input.eventKey];
  const account = definition.account === true;
  const result: NotifyResult = { notificationId: null, deliveries: [] };

  const user = input.userId ? await notificationRepository.findUser(input.userId) : null;
  if (input.userId && !user) return result;
  // Suspended or removed accounts get nothing except account messages.
  if (user && !account && user.status !== 'active') return result;

  const recipient = {
    name: input.recipient?.name ?? user?.full_name ?? '',
    email: input.recipient?.email !== undefined ? input.recipient.email : (user?.email ?? null),
    phone: input.recipient?.phone !== undefined ? input.recipient.phone : (user?.phone ?? null),
    language: input.recipient?.language ?? user?.language ?? 'en',
  };
  // Every variable the event allows has a value (empty when the caller has none), so a
  // template staff edited with any allowed variable always renders.
  const variables = toVariables({
    ...Object.fromEntries(definition.variables.map((v) => [v, ''])),
    name: recipient.name,
    app_url: appUrl(),
    ...input.data,
  });

  const languages = await notificationRepository.languageIds([recipient.language, 'en']);
  const languageOrder = [languages.get(recipient.language), languages.get('en')].filter(
    (id): id is string => Boolean(id),
  );
  const templates = await notificationRepository.findTemplates(input.eventKey, languageOrder);
  const disabled =
    user && !account
      ? await notificationRepository.disabledChannels(user.id, input.eventKey)
      : new Set<string>();

  if (user && !account) {
    const content = inAppContent(
      input.eventKey,
      pickTemplate(templates, 'in_app', languageOrder),
      variables,
    );
    const row = await notificationRepository.createNotification({
      userId: user.id,
      eventType: input.eventKey,
      title: content.title,
      body: content.body,
      entityType: input.entity?.type ?? null,
      entityId: input.entity?.id ?? null,
      data: toVariables(input.data ?? {}),
    });
    result.notificationId = row.id;
  }

  // Account messages go by email; an invitation to someone with only a phone goes by SMS.
  const accountChannels =
    definition.smsWithoutEmail && !recipient.email ? (['sms'] as const) : (['email'] as const);
  const channels = (account ? accountChannels : EXTERNAL_CHANNELS).filter(
    (channel) => !input.externalChannels || input.externalChannels.includes(channel),
  );
  for (const channel of channels) {
    const address = channel === 'email' ? recipient.email : recipient.phone;
    if (!address || disabled.has(channel)) continue;
    const template = pickTemplate(templates, channel, languageOrder);
    if (!template) {
      logger.debug(
        { event: 'notification.no_template', template: input.eventKey, channel },
        'No template for this channel; skipped',
      );
      continue;
    }
    const delivery = await notificationRepository.createDelivery({
      notificationId: result.notificationId,
      userId: user?.id ?? null,
      templateId: template.id,
      channel,
      toAddress: address,
    });
    try {
      await enqueue(QUEUE_FOR[channel], { deliveryId: delivery.id, variables });
      result.deliveries.push({ id: delivery.id, channel });
    } catch (err) {
      await notificationRepository.markDeliveryError(
        delivery.id,
        `Could not queue the message: ${safeErrorMessage(err)}`,
        true,
      );
      logger.error(
        {
          event: 'notification.queue_error',
          delivery_id: delivery.id,
          error: safeErrorMessage(err),
        },
        'Could not queue a notification',
      );
    }
  }
  return result;
}

/**
 * Notifies every active staff user who holds `permission` (any scope). With projectId, only
 * those who can open that project (projects:view_all, its officers, or a task in it).
 */
export async function notifyStaff(input: {
  permission: string;
  eventKey: EventKey;
  data?: Variables;
  entity?: { type: string; id: string } | null;
  projectId?: string | null;
}): Promise<NotifyResult[]> {
  const userIds = await notificationRepository.staffWithPermission(
    input.permission,
    input.projectId,
  );
  const results: NotifyResult[] = [];
  for (const userId of userIds) {
    results.push(
      await notify({ userId, eventKey: input.eventKey, data: input.data, entity: input.entity }),
    );
  }
  return results;
}

/* ------------------------------------------------------------------------- */
/* Background running: never breaks the caller                               */
/* ------------------------------------------------------------------------- */

/** At most one new-message email per conversation per recipient in this time. */
export const NEW_MESSAGE_EMAIL_INTERVAL_MS = 15 * 60 * 1000;

const pending = new Set<Promise<void>>();

function inBackground(label: string, work: () => Promise<unknown>): void {
  const task: Promise<void> = Promise.resolve()
    .then(work)
    .then(
      () => undefined,
      (err: unknown) => {
        logger.error(
          { event: 'notification.error', notification: label, error: safeErrorMessage(err) },
          'Notification failed',
        );
      },
    )
    .finally(() => pending.delete(task));
  pending.add(task);
}

/** Waits for notifications started in the background (tests, graceful shutdown). */
export async function notificationsSettled(): Promise<void> {
  while (pending.size) await Promise.allSettled([...pending]);
}

const staffAlert = (eventKey: keyof typeof STAFF_ALERT_PERMISSIONS) =>
  STAFF_ALERT_PERMISSIONS[eventKey];

type TaskForMessage = NonNullable<
  Awaited<ReturnType<typeof notificationRepository.findTaskForMessage>>
>;
const taskMessageData = (task: TaskForMessage) => ({
  task_reference: task.reference,
  task_type: task.task_type.replace(/_/g, ' '),
  request_reference: task.service_requests.reference,
  service_name: task.service_requests.services.name,
});

/** The task page of the person: /work/tasks/{id} for linguists, /admin/tasks/{id} for staff. */
async function taskLinkFor(userId: string, taskId: string): Promise<string> {
  const type = await notificationRepository.userType(userId);
  return appLink(type === 'linguist' ? `/work/tasks/${taskId}` : `/admin/tasks/${taskId}`);
}

/** "2026-12-31 17:00" in Malawi time (UTC+2). */
const formatDateTime = (date: Date) =>
  new Date(date.getTime() + 2 * 3_600_000).toISOString().slice(0, 16).replace('T', ' ');

/* ------------------------------------------------------------------------- */
/* The functions the modules call (names and signatures kept)                */
/* ------------------------------------------------------------------------- */

export const notificationService = {
  notify,
  notifyStaff,

  sendEmailVerification(input: { userId: string; email: string; name: string; token: string }) {
    inBackground('verify_email', () =>
      notify({
        userId: input.userId,
        recipient: { email: input.email, name: input.name },
        eventKey: 'verify_email',
        data: { verify_link: tokenLink('/verify-email', input.token) },
      }),
    );
  },

  sendPasswordReset(input: { userId: string; email: string; name: string; token: string }) {
    inBackground('password_reset', () =>
      notify({
        userId: input.userId,
        recipient: { email: input.email, name: input.name },
        eventKey: 'password_reset',
        data: { reset_link: tokenLink('/reset-password', input.token) },
      }),
    );
  },

  /**
   * Invitation to join (staff, linguist, or a client created by staff): by email, or by SMS
   * when the person has only a phone number. Callers: POST /admin/users/invite and
   * POST /admin/clients (and resending from reset-password).
   */
  sendInvitation(input: {
    email: string | null;
    phone?: string | null;
    name: string;
    token: string;
    invitedBy?: string;
    language?: string;
  }) {
    inBackground('invitation', () =>
      notify({
        recipient: {
          email: input.email,
          phone: input.phone ?? null,
          name: input.name,
          language: input.language,
        },
        eventKey: 'invitation',
        data: {
          invitation_link: tokenLink('/accept-invite', input.token),
          invited_by: input.invitedBy ?? 'Our team',
        },
      }),
    );
  },

  /** Tells staff a website form was sent. */
  notifyNewEnquiry(input: { enquiryId: string; enquiryType: string }) {
    inBackground('new_enquiry', () =>
      notifyStaff({
        permission: staffAlert('new_enquiry'),
        eventKey: 'new_enquiry',
        data: {
          enquiry_type: input.enquiryType.replace(/_/g, ' '),
          enquiry_link: appLink(`/admin/enquiries/${input.enquiryId}`),
        },
        entity: { type: 'enquiry', id: input.enquiryId },
      }),
    );
  },

  /** Confirms the submission to the client and alerts staff. */
  notifyProjectSubmitted(input: { projectId: string; reference: string }) {
    inBackground('project_submitted', async () => {
      const project = await notificationRepository.findProject(input.projectId);
      if (!project) return;
      const data = {
        project_reference: project.reference,
        project_title: project.title,
        project_link: appLink(`/projects/${project.id}`),
      };
      const entity = { type: 'project', id: project.id };
      await notify({ userId: project.client_user_id, eventKey: 'project_submitted', data, entity });
      await notifyStaff({
        permission: staffAlert('project_submitted_staff'),
        eventKey: 'project_submitted_staff',
        data: { ...data, client_name: project.users_projects_client_user_idTousers.full_name },
        entity,
        projectId: project.id,
      });
    });
  },

  /** Tells staff a client asked for a custom quote. */
  notifyQuoteRequest(input: { enquiryId: string; projectId: string }) {
    inBackground('quote_request_received', async () => {
      const project = await notificationRepository.findProject(input.projectId);
      if (!project) return;
      await notifyStaff({
        permission: staffAlert('quote_request_received'),
        eventKey: 'quote_request_received',
        data: {
          project_reference: project.reference,
          project_title: project.title,
          project_link: appLink(`/projects/${project.id}`),
          client_name: project.users_projects_client_user_idTousers.full_name,
        },
        entity: { type: 'project', id: project.id },
        projectId: project.id,
      });
    });
  },

  /** Quote accepted, declined or expired: alert staff. */
  notifyQuoteOutcome(input: {
    quoteId: string;
    outcome: 'accepted' | 'declined' | 'expired';
    reason?: string;
  }) {
    const eventKey = `quote_${input.outcome}` as const;
    inBackground(eventKey, async () => {
      const quote = await notificationRepository.findQuote(input.quoteId);
      if (!quote) return;
      await notifyStaff({
        permission: staffAlert(eventKey),
        eventKey,
        data: {
          quote_reference: quote.reference,
          project_reference: quote.projects.reference,
          project_link: appLink(`/projects/${quote.projects.id}`),
          amount: formatMoney(quote.total),
          currency: quote.currency,
          reason: input.reason ?? '',
        },
        entity: { type: 'quote', id: quote.id },
        projectId: quote.projects.id,
      });
    });
  },

  /**
   * The client asked for changes to a sent quote: tell the project's officer (else whoever
   * prepared the quote, else staff with quotes:create).
   */
  notifyQuoteChangesRequested(input: { quoteId: string; requestedBy: string; message: string }) {
    inBackground('quote_changes_requested', async () => {
      const quote = await notificationRepository.findQuote(input.quoteId);
      if (!quote) return;
      const client = await notificationRepository.findUser(input.requestedBy);
      const data = {
        quote_reference: quote.reference,
        project_reference: quote.projects.reference,
        project_link: appLink(`/projects/${quote.projects.id}`),
        client_name: client?.full_name ?? 'The client',
        message: input.message,
      };
      const entity = { type: 'quote', id: quote.id };
      const officer = quote.projects.assigned_officer_id ?? quote.prepared_by;
      if (officer) {
        await notify({ userId: officer, eventKey: 'quote_changes_requested', data, entity });
        return;
      }
      await notifyStaff({
        permission: staffAlert('quote_changes_requested'),
        eventKey: 'quote_changes_requested',
        data,
        entity,
        projectId: quote.projects.id,
      });
    });
  },

  /** Receipt for the client and an alert for finance staff. */
  notifyPaymentReceipt(input: { paymentId: string; reference: string; userId: string }) {
    inBackground('payment_confirmed', async () => {
      const payment = await notificationRepository.findPayment(input.paymentId);
      if (!payment) return;
      const data = {
        payment_reference: payment.reference,
        invoice_reference: payment.invoices.reference,
        amount: formatMoney(payment.amount),
        currency: payment.currency,
      };
      const entity = { type: 'payment', id: payment.id };
      await notify({
        userId: input.userId,
        eventKey: 'payment_confirmed',
        data: {
          ...data,
          receipt_link: appLink(
            `/invoices/${payment.invoices.id}/pay/return?payment=${payment.id}`,
          ),
        },
        entity,
      });
      await notifyStaff({
        permission: staffAlert('payment_confirmed_staff'),
        eventKey: 'payment_confirmed_staff',
        data: {
          ...data,
          method: payment.method.replace(/_/g, ' '),
          client_name: payment.users_payments_client_user_idTousers.full_name,
        },
        entity,
        projectId: payment.invoices.project_id,
      });
    });
  },

  /** Alerts finance staff: a provider reported a different amount; nothing was confirmed. */
  notifyPaymentAmountMismatch(input: {
    paymentId: string;
    provider: string;
    expected: string;
    reported: string;
  }) {
    inBackground('payment_amount_mismatch', async () => {
      const payment = await notificationRepository.findPayment(input.paymentId);
      if (!payment) return;
      await notifyStaff({
        permission: staffAlert('payment_amount_mismatch'),
        eventKey: 'payment_amount_mismatch',
        data: {
          payment_reference: payment.reference,
          invoice_reference: payment.invoices.reference,
          provider: input.provider,
          expected_amount: input.expected,
          reported_amount: input.reported,
          payment_link: appLink(`/admin/finance/payments/${payment.id}`),
        },
        entity: { type: 'payment', id: payment.id },
        projectId: payment.invoices.project_id,
      });
    });
  },

  /**
   * Overdue task (housekeeping job): the assignee and whoever assigned it. Awaited by the job,
   * so a failure is counted there. Returns how many people were notified.
   */
  async notifyTaskOverdue(input: {
    taskId: string;
    assigneeId: string;
    assignedById: string | null;
  }): Promise<number> {
    const task = await notificationRepository.findTaskForMessage(input.taskId);
    if (!task?.due_at) return 0;
    const [assigneeType, assigneeName] = await Promise.all([
      notificationRepository.userType(input.assigneeId),
      notificationRepository.userName(input.assigneeId),
    ]);
    const data = {
      ...taskMessageData(task),
      due_at: formatDateTime(task.due_at),
      assignee_name: assigneeName ?? 'the assignee',
    };
    const entity = { type: 'task', id: task.id };
    await notify({
      userId: input.assigneeId,
      eventKey: 'task_overdue',
      data: {
        ...data,
        task_link: appLink(
          assigneeType === 'linguist' ? `/work/tasks/${task.id}` : `/admin/tasks/${task.id}`,
        ),
      },
      entity,
    });
    if (!input.assignedById || input.assignedById === input.assigneeId) return 1;
    await notify({
      userId: input.assignedById,
      eventKey: 'task_overdue',
      data: { ...data, task_link: appLink(`/admin/tasks/${task.id}`) },
      entity,
    });
    return 2;
  },

  /** Tells the client a payment did not go through. */
  notifyPaymentFailed(input: { paymentId: string }) {
    inBackground('payment_failed', async () => {
      const payment = await notificationRepository.findPayment(input.paymentId);
      if (!payment) return;
      await notify({
        userId: payment.client_user_id,
        eventKey: 'payment_failed',
        data: {
          payment_reference: payment.reference,
          invoice_reference: payment.invoices.reference,
          amount: formatMoney(payment.amount),
          currency: payment.currency,
          reason: payment.failure_reason ?? 'The payment was not completed',
          invoice_link: appLink(`/invoices/${payment.invoices.id}/pay`),
        },
        entity: { type: 'payment', id: payment.id },
      });
    });
  },

  /** Tells the client finance staff did not accept a bank transfer proof. */
  notifyPaymentProofRejected(input: { paymentId: string; reason: string }) {
    inBackground('payment_proof_rejected', async () => {
      const payment = await notificationRepository.findPayment(input.paymentId);
      if (!payment) return;
      await notify({
        userId: payment.client_user_id,
        eventKey: 'payment_proof_rejected',
        data: {
          payment_reference: payment.reference,
          invoice_reference: payment.invoices.reference,
          amount: formatMoney(payment.amount),
          currency: payment.currency,
          reason: input.reason,
          payment_link: appLink(`/invoices/${payment.invoices.id}/pay?payment=${payment.id}`),
        },
        entity: { type: 'payment', id: payment.id },
      });
    });
  },

  /** Sends an invoice to its client (staff "send"; the PDF link opens GET /invoices/{id}/pdf). */
  notifyInvoiceSent(input: { invoiceId: string }) {
    inBackground('invoice_sent', async () => {
      const invoice = await notificationRepository.findInvoice(input.invoiceId);
      if (!invoice) return;
      await notify({
        userId: invoice.client_user_id,
        eventKey: 'invoice_sent',
        data: {
          invoice_reference: invoice.reference,
          project_reference: invoice.projects.reference,
          project_title: invoice.projects.title,
          amount: formatMoney(invoice.total.minus(invoice.amount_paid)),
          currency: invoice.currency,
          due_date: invoice.due_at ? formatDate(invoice.due_at) : '',
          invoice_link: appLink(`/invoices/${invoice.id}/pay`),
          pdf_link: appLink(`/invoices/${invoice.id}/pdf`),
        },
        entity: { type: 'invoice', id: invoice.id },
      });
    });
  },

  /** Tells finance staff a bank transfer proof is waiting for review. */
  notifyPaymentProofSubmitted(input: { paymentId: string }) {
    inBackground('payment_proof_submitted', async () => {
      const payment = await notificationRepository.findPayment(input.paymentId);
      if (!payment) return;
      await notifyStaff({
        permission: staffAlert('payment_proof_submitted'),
        eventKey: 'payment_proof_submitted',
        data: {
          payment_reference: payment.reference,
          invoice_reference: payment.invoices.reference,
          amount: formatMoney(payment.amount),
          currency: payment.currency,
          client_name: payment.users_payments_client_user_idTousers.full_name,
        },
        entity: { type: 'payment', id: payment.id },
        projectId: payment.invoices.project_id,
      });
    });
  },

  /**
   * Tells the client a deliverable is ready to review. Called by the dev helper now and by
   * the staff delivery step later.
   */
  notifyDeliverableReady(input: {
    deliverableId: string;
    message?: string | null;
    count?: number;
  }) {
    inBackground('deliverable_ready', async () => {
      const deliverable = await notificationRepository.findDeliverable(input.deliverableId);
      if (!deliverable) return;
      const request = deliverable.service_requests;
      await notify({
        userId: request.projects.client_user_id,
        eventKey: 'deliverable_ready',
        data: {
          project_reference: request.projects.reference,
          project_title: request.projects.title,
          request_reference: request.reference,
          version: deliverable.version,
          deliverable_link: appLink(`/deliverables/${deliverable.id}`),
          // The staff member's message to the client (POST .../publish message), or empty.
          delivery_message: input.message ?? '',
          file_count: input.count ?? 1,
        },
        entity: { type: 'deliverable', id: deliverable.id },
      });
    });
  },

  /** Tells staff a deliverable was approved by the client or automatically. */
  notifyDeliverableApproved(input: { deliverableId: string; automatic: boolean }) {
    inBackground('deliverable_approved', async () => {
      const deliverable = await notificationRepository.findDeliverable(input.deliverableId);
      if (!deliverable) return;
      const request = deliverable.service_requests;
      await notifyStaff({
        permission: staffAlert('deliverable_approved'),
        eventKey: 'deliverable_approved',
        data: {
          project_reference: request.projects.reference,
          request_reference: request.reference,
          version: deliverable.version,
          approved_by: input.automatic ? 'automatically (no answer in time)' : 'by the client',
          client_name: request.projects.users_projects_client_user_idTousers.full_name,
          project_link: appLink(`/admin/projects/${request.projects.id}`),
          request_link: appLink(`/admin/requests/${request.id}`),
          request_id: request.id,
          project_id: request.projects.id,
          deliverable_id: deliverable.id,
        },
        // The staff bell opens the request (Prompt B6; it was the deliverable).
        entity: { type: 'service_request', id: request.id },
        projectId: request.projects.id,
      });
    });
  },

  /** Tells staff (tasks:assign) a client asked for a revision. */
  notifyRevisionRequested(input: { revisionId: string }) {
    inBackground('revision_requested', async () => {
      const revision = await notificationRepository.findRevision(input.revisionId);
      if (!revision) return;
      const deliverable = await notificationRepository.findDeliverable(revision.deliverable_id);
      if (!deliverable) return;
      const request = deliverable.service_requests;
      await notifyStaff({
        permission: staffAlert('revision_requested'),
        eventKey: 'revision_requested',
        data: {
          project_reference: request.projects.reference,
          request_reference: request.reference,
          version: deliverable.version,
          reason_type: revision.reason_type,
          summary: revision.summary ?? '',
          client_name: revision.users_revision_requests_requested_byTousers.full_name,
          project_link: appLink(`/admin/projects/${request.projects.id}`),
          request_link: appLink(`/admin/requests/${request.id}`),
          request_id: request.id,
          project_id: request.projects.id,
          revision_id: revision.id,
        },
        // The staff bell opens the request (Prompt B6; it was the revision).
        entity: { type: 'service_request', id: request.id },
        projectId: request.projects.id,
      });
    });
  },

  /** Tells the client their revision request was declined, with the staff member's reason. */
  notifyRevisionDeclined(input: { revisionId: string; reason: string }) {
    inBackground('revision_declined', async () => {
      const revision = await notificationRepository.findRevision(input.revisionId);
      if (!revision) return;
      const deliverable = await notificationRepository.findDeliverable(revision.deliverable_id);
      if (!deliverable) return;
      const request = deliverable.service_requests;
      await notify({
        userId: revision.users_revision_requests_requested_byTousers.id,
        eventKey: 'revision_declined',
        data: {
          project_reference: request.projects.reference,
          request_reference: request.reference,
          version: deliverable.version,
          reason: input.reason,
          deliverable_link: appLink(`/deliverables/${deliverable.id}`),
        },
        entity: { type: 'deliverable', id: deliverable.id },
      });
    });
  },

  /**
   * Tells the other participants of a conversation about a new message. The in-app
   * notification always appears; the email goes out at most once per conversation per
   * recipient every 15 minutes, and not to participants who muted the conversation. The
   * message text is never put in the notification or the logs.
   */
  notifyNewMessage(input: { messageId: string }) {
    inBackground('new_message', async () => {
      const message = await notificationRepository.findMessage(input.messageId);
      if (!message || message.message_type === 'internal') return;
      const conversation = message.conversations;
      const subject =
        conversation.subject ??
        (conversation.projects
          ? `${conversation.projects.reference}: ${conversation.projects.title}`
          : conversation.support_tickets
            ? `${conversation.support_tickets.reference}: ${conversation.support_tickets.subject}`
            : 'your conversation');
      const since = new Date(Date.now() - NEW_MESSAGE_EMAIL_INTERVAL_MS);
      for (const participant of conversation.conversation_participants) {
        if (participant.user_id === message.sender_id) continue;
        const emailed =
          participant.is_muted ||
          (await notificationRepository.emailedSince(
            participant.user_id,
            'new_message',
            conversation.id,
            since,
          ));
        await notify({
          userId: participant.user_id,
          eventKey: 'new_message',
          data: {
            sender_name: message.users?.full_name ?? 'Our team',
            subject,
            conversation_link: appLink(`/messages?conversation=${conversation.id}`),
          },
          entity: { type: 'conversation', id: conversation.id },
          externalChannels: emailed ? [] : ['email'],
        });
      }
    });
  },

  /** Tells the client a quote was sent to them (email, in-app and SMS). */
  notifyQuoteSent(input: { quoteId: string }) {
    inBackground('quote_sent', async () => {
      const quote = await notificationRepository.findSentQuote(input.quoteId);
      if (!quote) return;
      await notify({
        userId: quote.projects.client_user_id,
        eventKey: 'quote_sent',
        data: {
          quote_reference: quote.reference,
          project_reference: quote.projects.reference,
          project_title: quote.projects.title,
          amount: formatMoney(quote.total),
          currency: quote.currency,
          valid_until: quote.valid_until ? quote.valid_until.toISOString().slice(0, 10) : '',
          quote_link: appLink(`/quotes/${quote.id}`),
        },
        entity: { type: 'quote', id: quote.id },
      });
    });
  },

  /** Tells a linguist (or staff member) a task was assigned to them. */
  notifyTaskAssigned(input: { taskId: string; assigneeId: string; assignedById: string }) {
    inBackground('task_assigned', async () => {
      const task = await notificationRepository.findTaskForMessage(input.taskId);
      if (!task) return;
      const [assigneeType, assignedBy] = await Promise.all([
        notificationRepository.userType(input.assigneeId),
        input.assignedById === input.assigneeId
          ? 'You'
          : notificationRepository.userName(input.assignedById),
      ]);
      await notify({
        userId: input.assigneeId,
        eventKey: 'task_assigned',
        data: {
          ...taskMessageData(task),
          due_at: task.due_at ? formatDateTime(task.due_at) : 'no deadline',
          assigned_by: assignedBy ?? 'A colleague',
          task_link: appLink(
            assigneeType === 'linguist' ? `/work/tasks/${task.id}` : `/admin/tasks/${task.id}`,
          ),
        },
        entity: { type: 'task', id: task.id },
      });
    });
  },

  /** Tells the previous assignee a task was given to someone else. */
  notifyTaskUnassigned(input: { taskId: string; previousAssigneeId: string }) {
    inBackground('task_unassigned', async () => {
      const task = await notificationRepository.findTaskForMessage(input.taskId);
      if (!task) return;
      await notify({
        userId: input.previousAssigneeId,
        eventKey: 'task_unassigned',
        data: taskMessageData(task),
        entity: { type: 'task', id: task.id },
      });
    });
  },

  /**
   * Tells the people who can review that a linguist submitted a task: active staff with
   * quality:review or tasks:edit whose scope of that permission includes the task. Links to
   * the review page.
   */
  notifyTaskSubmitted(input: { taskId: string; linguistId: string }) {
    inBackground('task_submitted', async () => {
      const task = await notificationRepository.findTaskForMessage(input.taskId);
      if (!task) return;
      const [linguistName, reviewers] = await Promise.all([
        notificationRepository.userName(input.linguistId),
        notificationRepository.taskReviewers(task.id, [staffAlert('task_submitted'), 'tasks:edit']),
      ]);
      for (const userId of reviewers) {
        await notify({
          userId,
          eventKey: 'task_submitted',
          data: {
            ...taskMessageData(task),
            linguist_name: linguistName ?? 'A linguist',
            task_link: appLink(`/admin/quality/${task.id}`),
          },
          entity: { type: 'task', id: task.id },
        });
      }
    });
  },

  /** Tells the linguist a reviewer returned their work (reason and number of line comments). */
  notifyTaskReturned(input: {
    taskId: string;
    assigneeId: string;
    reason: string;
    commentCount: number;
  }) {
    inBackground('task_returned', async () => {
      const task = await notificationRepository.findTaskForMessage(input.taskId);
      if (!task) return;
      await notify({
        userId: input.assigneeId,
        eventKey: 'task_returned',
        data: {
          ...taskMessageData(task),
          reason: input.reason,
          comment_count: input.commentCount,
          task_link: await taskLinkFor(input.assigneeId, task.id),
        },
        entity: { type: 'task', id: task.id },
      });
    });
  },

  /** Tells the linguist a reviewer approved their work. */
  notifyTaskApproved(input: { taskId: string; assigneeId: string }) {
    inBackground('task_approved', async () => {
      const task = await notificationRepository.findTaskForMessage(input.taskId);
      if (!task) return;
      await notify({
        userId: input.assigneeId,
        eventKey: 'task_approved',
        data: { ...taskMessageData(task), task_link: await taskLinkFor(input.assigneeId, task.id) },
        entity: { type: 'task', id: task.id },
      });
    });
  },

  /** Tells the assignee of a queued task that the steps it waited for are finished. */
  notifyTaskUnblocked(input: { taskId: string; assigneeId: string }) {
    inBackground('task_unblocked', async () => {
      const task = await notificationRepository.findTaskForMessage(input.taskId);
      if (!task) return;
      await notify({
        userId: input.assigneeId,
        eventKey: 'task_unblocked',
        data: { ...taskMessageData(task), task_link: await taskLinkFor(input.assigneeId, task.id) },
        entity: { type: 'task', id: task.id },
      });
    });
  },

  /** Tells the client work has started on a request (first task started). */
  notifyWorkStarted(input: { requestId: string }) {
    inBackground('work_started', async () => {
      const request = await notificationRepository.findRequestForClient(input.requestId);
      if (!request) return;
      const project = request.projects;
      await notify({
        userId: project.client_user_id,
        eventKey: 'work_started',
        data: {
          project_reference: project.reference,
          project_title: project.title,
          request_reference: request.reference,
          service_name: request.services.name,
          project_link: appLink(`/projects/${project.id}`),
        },
        entity: { type: 'service_request', id: request.id },
      });
    });
  },

  /** Tells an officer a request was assigned to them. */
  notifyRequestAssigned(input: { requestId: string; officerId: string; assignedById: string }) {
    inBackground('request_assigned', async () => {
      const request = await notificationRepository.findAssignedRequest(input.requestId);
      if (!request) return;
      const assignedBy =
        input.assignedById === input.officerId
          ? 'You'
          : ((await notificationRepository.userName(input.assignedById)) ?? 'A colleague');
      await notify({
        userId: input.officerId,
        eventKey: 'request_assigned',
        data: {
          request_reference: request.reference,
          project_reference: request.projects.reference,
          project_title: request.projects.title,
          service_name: request.services.name,
          client_name: request.projects.users_projects_client_user_idTousers.full_name,
          assigned_by: assignedBy,
          request_link: appLink(`/admin/requests/${request.id}`),
        },
        entity: { type: 'service_request', id: request.id },
      });
    });
  },

  /** Tells an officer an admin made them responsible for a project (Prompt B8). */
  notifyProjectOfficerAssigned(input: {
    projectId: string;
    officerId: string;
    assignedById: string;
  }) {
    inBackground('project_officer_assigned', async () => {
      const project = await notificationRepository.findProject(input.projectId);
      if (!project) return;
      const assignedBy =
        (await notificationRepository.userName(input.assignedById)) ?? 'An administrator';
      await notify({
        userId: input.officerId,
        eventKey: 'project_officer_assigned',
        data: {
          project_reference: project.reference,
          project_title: project.title,
          client_name: project.users_projects_client_user_idTousers.full_name,
          assigned_by: assignedBy,
          project_link: appLink(`/admin/projects/${project.id}`),
        },
        entity: { type: 'project', id: project.id },
      });
    });
  },

  /** Tells support staff a ticket was opened (event ticket_created) or the client replied. */
  notifyTicket(input: { ticketId: string; event: 'ticket_created' | 'ticket_reply' }) {
    inBackground(input.event, async () => {
      const ticket = await notificationRepository.findTicket(input.ticketId);
      if (!ticket) return;
      await notifyStaff({
        permission: staffAlert(input.event),
        eventKey: input.event,
        data: {
          ticket_reference: ticket.reference,
          subject: ticket.subject,
          category: ticket.category,
          client_name: ticket.users_support_tickets_user_idTousers?.full_name ?? 'A user',
          ticket_link: appLink(`/admin/support/${ticket.id}`),
        },
        entity: { type: 'ticket', id: ticket.id },
      });
    });
  },

  /**
   * Tells every active super admin (in-app and email) that an important setting changed
   * (settings registry: alertSuperAdmins). The values are not in the message; they are in the
   * audit log entry the link opens.
   */
  notifyCriticalSettingChanged(input: {
    key: string;
    description: string;
    changedById: string;
    /** settings.id, to link to its audit entries. */
    settingId: string;
    changedAt: Date;
  }) {
    inBackground('critical_setting_changed', async () => {
      const [ids, changedBy] = await Promise.all([
        notificationRepository.activeSuperAdmins(),
        notificationRepository.userName(input.changedById),
      ]);
      for (const userId of ids) {
        await notify({
          userId,
          eventKey: 'critical_setting_changed',
          data: {
            setting_key: input.key,
            setting_description: input.description,
            changed_by: changedBy ?? 'A staff member',
            changed_at: formatDateTime(input.changedAt),
            settings_link: appLink(`/admin/audit?entity_type=setting&entity_id=${input.settingId}`),
          },
          entity: null,
        });
      }
    });
  },

  /** TODO(phase-2): SMS delivery. Phone-only users cannot receive a reset link yet. */
  sendPasswordResetSms(input: { userId: string }) {
    logger.info(
      { event: 'auth.password_reset', user_id: input.userId, channel: 'sms' },
      'SMS not available yet (phase 2); reset not sent',
    );
  },
};
