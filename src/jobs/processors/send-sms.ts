import { processDelivery } from '../../services/notification-delivery.service.js';
import type { DeliveryJobData } from '../queues.js';

/** send-sms: renders and sends one queued SMS delivery (src/lib/sms.ts). */
export function sendSms(data: DeliveryJobData, attempt = { final: true }) {
  return processDelivery('sms', data, attempt);
}
