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

/** The template for a channel: user's language first, then English; highest version. */
function pickTemplate(
  templates: readonly TemplateRow[],
  channel: Channel,
  languageOrder: readonly string[],
): TemplateRow | null {
  for (const languageId of languageOrder) {
    const found = templates.find((t) => t.channel === channel && t.language_id === languageId);
    if (found) return found;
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
  const variables = toVariables({ name: recipient.name, app_url: appUrl(), ...input.data });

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

  const channels = account ? (['email'] as const) : EXTERNAL_CHANNELS;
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

/** Notifies every active staff user who holds `permission` (any scope). */
export async function notifyStaff(input: {
  permission: string;
  eventKey: EventKey;
  data?: Variables;
  entity?: { type: string; id: string } | null;
}): Promise<NotifyResult[]> {
  const userIds = await notificationRepository.staffWithPermission(input.permission);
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
   * Invitation to join (staff, linguist or organisation member). No caller yet: the admin
   * "invite user" endpoint comes in a later step.
   */
  sendInvitation(input: {
    email: string;
    name: string;
    token: string;
    invitedBy?: string;
    language?: string;
  }) {
    inBackground('invitation', () =>
      notify({
        recipient: { email: input.email, name: input.name, language: input.language },
        eventKey: 'invitation',
        data: {
          invitation_link: tokenLink('/accept-invitation', input.token),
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
        data: { ...data, receipt_link: appLink(`/payments/${payment.id}`) },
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
      });
    });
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
          invoice_link: appLink(`/invoices/${payment.invoices.id}`),
        },
        entity: { type: 'payment', id: payment.id },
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
      });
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
