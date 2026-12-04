import type { Decimal } from '../../common/money.js';

/** Methods that go through an external provider (bank transfer and wallet do not). */
export type ProviderMethod = 'airtel_money' | 'tnm_mpamba' | 'card';

export interface InitiateInput {
  paymentId: string;
  /** Our payment reference (PAY-...), shown to the payer. */
  reference: string;
  method: ProviderMethod;
  amount: Decimal;
  currency: string;
  /** +265 number for mobile money; null for card. */
  payerPhone: string | null;
  description: string;
}

/**
 * What a provider tells us. `response` is stored in payments.provider_response, so it must
 * never contain secrets, tokens or full phone numbers.
 */
export interface InitiateResult {
  status: 'pending' | 'failed';
  providerReference: string | null;
  /** Card: the hosted checkout page the client is sent to. */
  checkoutUrl: string | null;
  failureReason: string | null;
  response: Record<string, unknown>;
}

export interface StatusResult {
  status: 'pending' | 'confirmed' | 'failed';
  failureReason: string | null;
  response: Record<string, unknown>;
}

/** A verified webhook call (later step). */
export interface WebhookResult {
  providerReference: string;
  result: StatusResult;
}

export interface PaymentProvider {
  /** Stored in payments.provider (varchar 40). */
  readonly name: string;
  initiate(input: InitiateInput): Promise<InitiateResult>;
  getStatus(providerReference: string): Promise<StatusResult>;
  /**
   * Checks a webhook's signature and reads it. Stub for now: the webhook endpoint
   * (POST /webhooks/payments/{provider}) comes in a later step.
   */
  verifyWebhook(
    headers: Record<string, string | undefined>,
    rawBody: Buffer,
  ): Promise<WebhookResult | null>;
  /** TODO(phase-2): refunds. */
  refund(providerReference: string, amount: Decimal): Promise<never>;
}
