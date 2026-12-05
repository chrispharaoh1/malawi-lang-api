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

export interface PaymentProvider {
  /** Stored in payments.provider (varchar 40). */
  readonly name: string;
  initiate(input: InitiateInput): Promise<InitiateResult>;
  getStatus(providerReference: string): Promise<StatusResult>;
  // Webhooks: see webhook.interface.ts (one PaymentWebhookAdapter per provider).
  /** TODO(phase-2): refunds. */
  refund(providerReference: string, amount: Decimal): Promise<never>;
}
