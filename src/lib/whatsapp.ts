import { maskPhone } from '../common/mask.js';
import { isProduction } from '../config/env.js';
import { logger } from './logger.js';

/*
 * WhatsApp provider interface. Only a development adapter exists: it logs the masked number
 * and the event, and sends nothing. The real adapter (WhatsApp Business API or a partner)
 * comes when a provider is chosen; no real API calls are written here on purpose.
 */

export interface WhatsappMessage {
  to: string;
  text: string;
  /** Approved WhatsApp template id (notification_templates.whatsapp_template_id), if any. */
  templateId: string | null;
  event: string;
}

export interface WhatsappProvider {
  readonly name: string;
  send(message: WhatsappMessage): Promise<{ messageId: string | null }>;
}

export const devWhatsappProvider: WhatsappProvider = {
  name: 'dev-whatsapp',
  send(message) {
    logger.info(
      { event: 'whatsapp.dev', template: message.event, to: maskPhone(message.to) },
      'WhatsApp message not sent (development adapter)',
    );
    return Promise.resolve({ messageId: null });
  },
};

const notConfigured: WhatsappProvider = {
  name: 'none',
  send() {
    return Promise.reject(new Error('WhatsApp is not configured: no provider adapter yet'));
  },
};

let override: WhatsappProvider | null = null;

/** Tests only. */
export function setWhatsappProviderForTests(provider: WhatsappProvider | null): void {
  override = provider;
}

export function whatsappProvider(): WhatsappProvider {
  return override ?? (isProduction ? notConfigured : devWhatsappProvider);
}
