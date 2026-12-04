import type { DeliveryJobData } from '../jobs/queues.js';
import { logger } from '../lib/logger.js';
import { mailer } from '../lib/mailer.js';
import { smsProvider } from '../lib/sms.js';
import { whatsappProvider } from '../lib/whatsapp.js';
import { notificationRepository } from './notification.repository.js';
import { safeErrorMessage } from './notification.service.js';
import { htmlToText, renderTemplate, TemplateError } from './template.service.js';

export type DeliveryChannel = 'email' | 'sms' | 'whatsapp';
export type DeliveryOutcome = 'sent' | 'failed' | 'skipped';

/**
 * Sends one queued delivery: renders its template with the job's variables, sends it on the
 * channel and records "sent" (with sent_at), or the error. On a send error that is not the
 * final attempt the error is recorded, the status stays "queued" and the error is rethrown so
 * the queue retries. A template error never succeeds on retry, so it fails at once.
 * The rendered text is never stored or logged.
 */
export async function processDelivery(
  channel: DeliveryChannel,
  data: DeliveryJobData,
  attempt: { final: boolean } = { final: true },
): Promise<DeliveryOutcome> {
  const delivery = await notificationRepository.findDelivery(data.deliveryId);
  // Already sent (job ran twice) or gone: nothing to do.
  if (!delivery || delivery.status !== 'queued') return 'skipped';
  const template = delivery.notification_templates;
  const log = { event: 'notification.delivery', delivery_id: delivery.id, channel };

  if (delivery.channel !== channel || !template) {
    await notificationRepository.markDeliveryError(
      delivery.id,
      'Template or channel missing',
      true,
    );
    return 'failed';
  }

  let message: { subject: string; html: string; text: string };
  try {
    const html = renderTemplate(template.body, data.variables, { html: channel === 'email' });
    message = {
      subject: renderTemplate(template.subject ?? '', data.variables),
      html,
      text: channel === 'email' ? htmlToText(html) : html,
    };
  } catch (err) {
    if (!(err instanceof TemplateError)) throw err;
    await notificationRepository.markDeliveryError(delivery.id, err.message, true);
    logger.warn({ ...log, template: template.code, error: err.message }, 'Template error');
    return 'failed';
  }

  try {
    let sent: { messageId: string | null };
    if (channel === 'email') {
      sent = await mailer().send({
        to: delivery.to_address,
        subject: message.subject,
        html: message.html,
        text: message.text,
      });
    } else if (channel === 'sms') {
      sent = await smsProvider().send({
        to: delivery.to_address,
        text: message.text,
        event: template.code,
      });
    } else {
      sent = await whatsappProvider().send({
        to: delivery.to_address,
        text: message.text,
        templateId: template.whatsapp_template_id,
        event: template.code,
      });
    }
    await notificationRepository.markDeliverySent(delivery.id, sent.messageId);
    logger.info({ ...log, template: template.code }, 'Notification sent');
    return 'sent';
  } catch (err) {
    const error = safeErrorMessage(err);
    await notificationRepository.markDeliveryError(delivery.id, error, attempt.final);
    logger.warn({ ...log, template: template.code, error, final: attempt.final }, 'Send failed');
    if (attempt.final) return 'failed';
    throw err;
  }
}
