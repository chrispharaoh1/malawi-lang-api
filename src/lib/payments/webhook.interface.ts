/**
 * Inbound payment webhooks (POST /webhooks/payments/{provider}). One adapter per provider:
 * it checks the signature on the RAW body, then reads the event into this common shape.
 */

/** A payment event read from a verified webhook. */
export interface PaymentWebhookEvent {
  /** The provider's id for this event; with the provider name it is unique (webhook_events). */
  eventId: string;
  eventType: string | null;
  /** The provider's transaction reference (payments.provider_reference), when sent. */
  providerReference: string | null;
  /** Our payment reference (PAY-...), when the provider echoes it. */
  paymentReference: string | null;
  status: 'pending' | 'confirmed' | 'failed' | 'cancelled';
  /**
   * The payer approved but the money is not taken yet (PayPal CHECKOUT.ORDER.APPROVED): the
   * handler asks the provider to capture (PaymentProvider.getStatus) and applies that result.
   */
  captureRequired?: boolean;
  failureReason: string | null;
  /** Decimal string ("12500.00"), as the provider reported it; null when not sent. */
  amount: string | null;
  currency: string | null;
  /**
   * What is stored in webhook_events.payload: the event with personal data masked (phone
   * numbers), never the signature or secrets.
   */
  payload: Record<string, unknown>;
}

export type SignatureCheck =
  | { ok: true }
  | { ok: false; reason: 'missing_signature' | 'invalid_signature' | 'expired_timestamp' };

export type ParseResult =
  | { ok: true; event: PaymentWebhookEvent }
  | { ok: false; issues: { path: string; message: string }[] };

export interface PaymentWebhookAdapter {
  /** The {provider} path segment, and payments.provider of the payments it may change. */
  readonly name: string;
  /** False until the provider's real scheme is written or its secret is configured: 404. */
  available(): boolean | Promise<boolean>;
  /** Signature (HMAC, constant-time compare) and, when the provider sends one, timestamp age. */
  verify(
    headers: Record<string, string | string[] | undefined>,
    rawBody: Buffer,
    now: Date,
  ): SignatureCheck | Promise<SignatureCheck>;
  /** Reads the body; only called after verify() succeeded. */
  parse(rawBody: Buffer): ParseResult;
}

/** Events older (or further in the future) than this are refused as replays. */
export const WEBHOOK_MAX_AGE_SECONDS = 5 * 60;

/**
 * For real providers until their scheme is written: never available (404), so nothing is
 * accepted from them. Each adapter file says what remains to be done.
 */
export function placeholderWebhook(name: string): PaymentWebhookAdapter {
  return {
    name,
    available: () => false,
    verify: () => ({ ok: false, reason: 'invalid_signature' }),
    parse: () => ({ ok: false, issues: [{ path: '', message: 'Not implemented' }] }),
  };
}
