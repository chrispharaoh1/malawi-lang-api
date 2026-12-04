import { processDelivery } from '../../services/notification-delivery.service.js';
import type { DeliveryJobData } from '../queues.js';

/** send-whatsapp: renders and sends one queued WhatsApp delivery (src/lib/whatsapp.ts). */
export function sendWhatsapp(data: DeliveryJobData, attempt = { final: true }) {
  return processDelivery('whatsapp', data, attempt);
}
