import { z } from 'zod';
import { env } from '../../config/env.js';
import { PAYPAL_SECRET_VARIABLES } from '../../config/settings-registry.js';
import { settingsService } from '../../services/settings.service.js';

/*
 * PayPal configuration: client id, mode and webhook id from the admin settings
 * (payments.paypal.*), the client secret from the environment variable that
 * payments.paypal.secret_ref names. The secret is never stored in the database or logged.
 */

export const PAYPAL_BASE_URLS = {
  sandbox: 'https://api-m.sandbox.paypal.com',
  live: 'https://api-m.paypal.com',
} as const;

export interface PaypalConfig {
  clientId: string;
  secret: string;
  mode: 'sandbox' | 'live';
  webhookId: string;
  baseUrl: string;
}

/** Why PayPal is off (for logs and the admin integrations screen; never the secret). */
export type PaypalUnavailableReason =
  | 'client_id_missing'
  | 'webhook_id_missing'
  | 'secret_missing'
  | 'mode_mismatch';

const text = z.string().trim().min(1);

/**
 * The configuration, or why PayPal cannot be used. Mode must match PAYMENT_PROVIDER_MODE:
 * PayPal sandbox only with the payment sandbox, PayPal live only in live mode.
 */
export async function loadPaypalConfig(): Promise<
  { ok: true; config: PaypalConfig } | { ok: false; reason: PaypalUnavailableReason }
> {
  const values = await settingsService.paypalValues();
  const clientId = text.safeParse(values.clientId);
  if (!clientId.success) return { ok: false, reason: 'client_id_missing' };
  const webhookId = text.safeParse(values.webhookId);
  if (!webhookId.success) return { ok: false, reason: 'webhook_id_missing' };
  const ref = z.enum(PAYPAL_SECRET_VARIABLES).safeParse(values.secretRef ?? 'PAYPAL_CLIENT_SECRET');
  const secret = ref.success ? env[ref.data] : undefined;
  if (!secret) return { ok: false, reason: 'secret_missing' };
  const mode = values.mode === 'live' ? 'live' : 'sandbox';
  if (mode !== env.PAYMENT_PROVIDER_MODE) return { ok: false, reason: 'mode_mismatch' };
  return {
    ok: true,
    config: {
      clientId: clientId.data,
      secret,
      mode,
      webhookId: webhookId.data,
      baseUrl: PAYPAL_BASE_URLS[mode],
    },
  };
}

/** True when PayPal can take payments now. */
export async function paypalAvailable(): Promise<boolean> {
  return (await loadPaypalConfig()).ok;
}
