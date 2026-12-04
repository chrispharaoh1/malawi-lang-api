import { maskPhone } from '../common/mask.js';
import { isProduction } from '../config/env.js';
import { logger } from './logger.js';

/*
 * SMS provider interface. Only a development adapter exists: it logs the masked number and
 * the event, and sends nothing. Real adapters (e.g. Africa's Talking, a local aggregator)
 * come when a provider is chosen; no real API calls are written here on purpose.
 */

export interface SmsMessage {
  /** E.164, e.g. +265991234567. */
  to: string;
  text: string;
  /** Template code, for logs. */
  event: string;
}

export interface SmsProvider {
  readonly name: string;
  send(message: SmsMessage): Promise<{ messageId: string | null }>;
}

export const devSmsProvider: SmsProvider = {
  name: 'dev-sms',
  send(message) {
    logger.info(
      { event: 'sms.dev', template: message.event, to: maskPhone(message.to) },
      'SMS not sent (development adapter)',
    );
    return Promise.resolve({ messageId: null });
  },
};

const notConfigured: SmsProvider = {
  name: 'none',
  send() {
    return Promise.reject(new Error('SMS is not configured: no SMS provider adapter yet'));
  },
};

let override: SmsProvider | null = null;

/** Tests only. */
export function setSmsProviderForTests(provider: SmsProvider | null): void {
  override = provider;
}

export function smsProvider(): SmsProvider {
  return override ?? (isProduction ? notConfigured : devSmsProvider);
}
