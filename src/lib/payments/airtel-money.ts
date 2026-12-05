/**
 * Airtel Money adapter: placeholder.
 *
 * The real adapter will be added once a provider (direct Airtel Money API or an aggregator)
 * is chosen. It will implement PaymentProvider from ./provider.interface.ts. Until then,
 * PAYMENT_PROVIDER_MODE=sandbox uses the simulator, and live mode answers
 * 503 PROVIDER_NOT_CONFIGURED for this method. No real API calls are written here on purpose.
 */
import { placeholderWebhook } from './webhook.interface.js';

/**
 * Webhook (POST /webhooks/payments/airtel_money): placeholder, answers 404.
 * TODO(launch): implement Airtel Money's real signature scheme here, following
 * ./simulator-webhook.ts: read the signature header the provider documents, compute the HMAC
 * with AIRTEL_MONEY_WEBHOOK_SECRET over the exact RAW body (and timestamp, if the provider signs one),
 * compare with crypto.timingSafeEqual, refuse timestamps older than WEBHOOK_MAX_AGE_SECONDS,
 * then map the provider's body to PaymentWebhookEvent (event id, our reference or the
 * provider reference, status, amount, currency) with phone numbers masked in payload.
 * available() should then be: PAYMENT_PROVIDER_MODE=live and AIRTEL_MONEY_WEBHOOK_SECRET set.
 */
export const airtelMoneyWebhook = placeholderWebhook('airtel_money');
