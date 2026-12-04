/**
 * Notification service (stub). Picks a channel and template and queues delivery.
 *
 * TODO: render notification_templates, write notification_deliveries and send through a
 * BullMQ queue (send-email / send-sms jobs) once Redis, mail and SMS are set up.
 * For now it only logs. Tokens and links are logged in development only, so you can test
 * the flows locally; elsewhere only the event and user id are logged.
 */
import { env, isDevelopment } from '../config/env.js';
import { logger } from '../lib/logger.js';

type EmailEvent = 'auth.verify_email' | 'auth.password_reset';

interface EmailMessage {
  event: EmailEvent;
  userId: string;
  to: string;
  name: string;
  /** Link containing a secret token: never logged outside development. */
  link: string;
}

function queueEmail(message: EmailMessage): void {
  const base = { event: message.event, user_id: message.userId, channel: 'email' };
  if (isDevelopment) {
    logger.info({ ...base, to: message.to, link: message.link }, 'Email queued (stub, not sent)');
  } else {
    logger.info(base, 'Email queued (stub, not sent)');
  }
}

const appLink = (path: string, token: string) =>
  `${env.APP_URL.replace(/\/$/, '')}${path}?token=${encodeURIComponent(token)}`;

export const notificationService = {
  sendEmailVerification(input: { userId: string; email: string; name: string; token: string }) {
    queueEmail({
      event: 'auth.verify_email',
      userId: input.userId,
      to: input.email,
      name: input.name,
      link: appLink('/verify-email', input.token),
    });
  },

  sendPasswordReset(input: { userId: string; email: string; name: string; token: string }) {
    queueEmail({
      event: 'auth.password_reset',
      userId: input.userId,
      to: input.email,
      name: input.name,
      link: appLink('/reset-password', input.token),
    });
  },

  /**
   * Tells staff a website form was sent. Logs only the id and type (no personal details).
   * TODO: email/in-app notification to staff with enquiries permission once templates exist.
   */
  notifyNewEnquiry(input: { enquiryId: string; enquiryType: string }) {
    logger.info(
      { event: 'enquiry.received', enquiry_id: input.enquiryId, enquiry_type: input.enquiryType },
      'Staff notification queued (stub, not sent)',
    );
  },

  /**
   * Tells staff a client submitted a project for review. Logs only ids and the reference.
   * TODO: notify officers with requests:view (email/in-app) once templates exist.
   */
  notifyProjectSubmitted(input: { projectId: string; reference: string }) {
    logger.info(
      { event: 'project.submitted', project_id: input.projectId, reference: input.reference },
      'Staff notification queued (stub, not sent)',
    );
  },

  /**
   * Tells staff a client asked for a custom quote (saved as an enquiry). Ids only.
   * TODO: notify officers with quotes permissions once templates exist.
   */
  notifyQuoteRequest(input: { enquiryId: string; projectId: string }) {
    logger.info(
      { event: 'quote.requested', enquiry_id: input.enquiryId, project_id: input.projectId },
      'Staff notification queued (stub, not sent)',
    );
  },

  /**
   * Sends the client a receipt for a confirmed payment. Ids only.
   * TODO: email the receipt (link to GET /payments/{id}/receipt) once templates exist.
   */
  notifyPaymentReceipt(input: { paymentId: string; reference: string; userId: string }) {
    logger.info(
      {
        event: 'payment.receipt',
        payment_id: input.paymentId,
        reference: input.reference,
        user_id: input.userId,
      },
      'Receipt notification queued (stub, not sent)',
    );
  },

  /** TODO(phase-2): SMS delivery. Phone-only users cannot receive a reset link yet. */
  sendPasswordResetSms(input: { userId: string }) {
    logger.info(
      { event: 'auth.password_reset', user_id: input.userId, channel: 'sms' },
      'SMS not available yet (phase 2); reset not sent',
    );
  },
};
