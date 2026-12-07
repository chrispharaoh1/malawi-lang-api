import type { Decimal } from '../../common/money.js';

/** Methods that go through an external provider (bank transfer and wallet do not). */
export type ProviderMethod = 'airtel_money' | 'tnm_mpamba' | 'card' | 'paypal';

export interface InitiateInput {
  paymentId: string;
  /** Our payment reference (PAY-...), shown to the payer. */
  reference: string;
  method: ProviderMethod;
  amount: Decimal;
  currency: string;
  /** +265 number for mobile money; null otherwise. */
  payerPhone: string | null;
  description: string;
  /**
   * Redirect methods (card, PayPal): where the provider sends the payer back after paying or
   * cancelling. Built by the server from APP_URL, never from client input; null otherwise.
   */
  returnUrl: string | null;
  cancelUrl: string | null;
}

/**
 * What a provider tells us. `response` is stored in payments.provider_response, so it must
 * never contain secrets, tokens or full phone numbers.
 */
export interface InitiateResult {
  status: 'pending' | 'failed';
  providerReference: string | null;
  /** Redirect methods: the hosted page (card checkout, PayPal approval) the payer opens. */
  checkoutUrl: string | null;
  failureReason: string | null;
  response: Record<string, unknown>;
}

/**
 * A payment's state at the provider.
 *  - cancelled: the payer cancelled, or the provider voided the payment;
 *  - expired: the provider no longer knows the payment (approval window passed).
 */
export interface StatusResult {
  status: 'pending' | 'confirmed' | 'failed' | 'cancelled' | 'expired';
  failureReason: string | null;
  response: Record<string, unknown>;
}

export interface RefundInput {
  /** Our refund id; providers use it to make the call idempotent. */
  refundId: string;
  /** payments.provider_reference (PayPal: the order id). */
  providerReference: string;
  /** payments.provider_response, for provider data such as PayPal's capture id. */
  providerResponse: Record<string, unknown>;
  amount: Decimal;
  currency: string;
}

export interface RefundResult {
  status: 'processed' | 'pending' | 'failed';
  /** The provider's refund id (refunds.provider_reference). */
  providerReference: string | null;
  failureReason: string | null;
  response: Record<string, unknown>;
}

export interface PaymentProvider {
  /** Stored in payments.provider (varchar 40). */
  readonly name: string;
  initiate(input: InitiateInput): Promise<InitiateResult>;
  /**
   * The payment's state. A provider that needs a server-side capture (PayPal) captures an
   * approved payment here, so polling, the payer's return and webhooks all confirm the same way.
   */
  getStatus(providerReference: string): Promise<StatusResult>;
  // Webhooks: see webhook.interface.ts (one PaymentWebhookAdapter per provider).
  /**
   * Returns money to the payer. TODO(phase-2): called by POST /admin/refunds/{id}/process;
   * only PayPal implements it so far.
   */
  refund(input: RefundInput): Promise<RefundResult>;
}
