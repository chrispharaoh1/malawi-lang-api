import { processDelivery } from '../../services/notification-delivery.service.js';
import type { DeliveryJobData } from '../queues.js';

/** send-email: renders and sends one queued email delivery (Nodemailer). */
export function sendEmail(data: DeliveryJobData, attempt = { final: true }) {
  return processDelivery('email', data, attempt);
}
