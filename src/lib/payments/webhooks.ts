import { airtelMoneyWebhook } from './airtel-money.js';
import { cardGatewayWebhook } from './card-gateway.js';
import { simulatorWebhook } from './simulator-webhook.js';
import { tnmMpambaWebhook } from './tnm-mpamba.js';
import type { PaymentWebhookAdapter } from './webhook.interface.js';

export type { PaymentWebhookAdapter, PaymentWebhookEvent } from './webhook.interface.js';

/** Every provider that may call POST /webhooks/payments/{provider}. */
const ADAPTERS: readonly PaymentWebhookAdapter[] = [
  simulatorWebhook,
  airtelMoneyWebhook,
  tnmMpambaWebhook,
  cardGatewayWebhook,
];

/** The adapter for a {provider} path segment, or null (unknown or not available: 404). */
export function paymentWebhookAdapter(provider: string): PaymentWebhookAdapter | null {
  const adapter = ADAPTERS.find((a) => a.name === provider);
  return adapter?.available() ? adapter : null;
}
