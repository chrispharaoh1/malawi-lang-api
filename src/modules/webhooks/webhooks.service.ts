import type { Prisma } from '@prisma/client';
import { AppError, NotFoundError, ValidationError } from '../../common/errors.js';
import { Decimal, formatMoney } from '../../common/money.js';
import { logger } from '../../lib/logger.js';
import { paymentWebhookAdapter, type PaymentWebhookEvent } from '../../lib/payments/webhooks.js';
import { auditService } from '../../services/audit.service.js';
import { notificationService, safeErrorMessage } from '../../services/notification.service.js';
import { providerByName } from '../../lib/payments/index.js';
import { applyProviderResult } from '../payments/payments.service.js';
import { webhooksRepository, type WebhookPayment } from './webhooks.repository.js';

/**
 * What happened to an accepted event. Only signature or body problems answer 4xx: everything
 * else answers 200, so the provider stops resending (the 30-second poll still checks pending
 * payments, so a failed event is caught up there).
 */
export type WebhookOutcome =
  | 'processed' // applied (or the payment was already final: nothing changed)
  | 'duplicate' // this event id was received before: nothing done
  | 'ignored' // no matching payment, or nothing to apply (still pending)
  | 'amount_mismatch' // NOT confirmed; finance staff alerted
  | 'error'; // could not be processed now; logged, the poll catches up

/** A "received" event untouched this long is taken over by the provider's retry. */
const STALE_MS = 2 * 60_000;

const REJECTIONS = {
  missing_signature: [401, 'WEBHOOK_SIGNATURE_MISSING', 'The webhook signature is missing'],
  invalid_signature: [401, 'WEBHOOK_SIGNATURE_INVALID', 'The webhook signature is not valid'],
  expired_timestamp: [
    401,
    'WEBHOOK_TIMESTAMP_EXPIRED',
    'The webhook is older than 5 minutes; it may be a replay',
  ],
} as const;

/** Amount and currency must match the payment exactly before a confirmation is applied. */
function amountMatches(payment: WebhookPayment, event: PaymentWebhookEvent): boolean {
  if (!event.amount || !event.currency) return false;
  return new Decimal(event.amount).equals(payment.amount) && event.currency === payment.currency;
}

async function handleEvent(
  provider: string,
  eventRowId: string,
  event: PaymentWebhookEvent,
  ip: string | null,
): Promise<{ outcome: WebhookOutcome; paymentId: string | null }> {
  const payment = await webhooksRepository.findPayment(provider, {
    providerReference: event.providerReference,
    reference: event.paymentReference,
  });
  if (!payment) {
    await webhooksRepository.finishEvent(eventRowId, 'ignored', 'No payment matches the reference');
    return { outcome: 'ignored', paymentId: null };
  }
  if (event.captureRequired) {
    // Approved but not captured (PayPal): capture server-side, then apply what PayPal says.
    const capturer = providerByName(provider);
    const reference = payment.provider_reference ?? event.providerReference;
    if (capturer && reference) {
      const result = await capturer.getStatus(reference);
      if (result.status !== 'pending') {
        await applyProviderResult(payment.id, {
          ...result,
          response: { ...result.response, webhook: true, provider, event_id: event.eventId },
        });
        await webhooksRepository.finishEvent(eventRowId, 'processed', null);
        return { outcome: 'processed', paymentId: payment.id };
      }
    }
  }
  if (event.status === 'pending') {
    await webhooksRepository.finishEvent(eventRowId, 'ignored', 'Still pending: nothing to apply');
    return { outcome: 'ignored', paymentId: payment.id };
  }
  if (event.status === 'confirmed' && !amountMatches(payment, event)) {
    const expected = `${formatMoney(payment.amount)} ${payment.currency}`;
    const reported = event.amount
      ? `${formatMoney(event.amount)} ${event.currency ?? '(no currency)'}`
      : '(no amount sent)';
    await webhooksRepository.finishEvent(
      eventRowId,
      'failed',
      `Amount mismatch: expected ${expected}, reported ${reported}`,
    );
    await auditService.log({
      action: 'payment.webhook_amount_mismatch',
      entityType: 'payment',
      entityId: payment.id,
      before: {
        status: payment.status,
        amount: payment.amount.toFixed(2),
        currency: payment.currency,
      },
      after: {
        status: payment.status,
        reported_amount: event.amount,
        reported_currency: event.currency,
        provider,
        event_id: event.eventId,
      },
      context: { actorId: null, ipAddress: ip, userAgent: null },
    });
    notificationService.notifyPaymentAmountMismatch({
      paymentId: payment.id,
      provider,
      expected,
      reported,
    });
    logger.warn(
      {
        event: 'webhook.amount_mismatch',
        provider,
        event_id: event.eventId,
        payment_id: payment.id,
      },
      'Webhook amount does not match the payment; not confirmed',
    );
    return { outcome: 'amount_mismatch', paymentId: payment.id };
  }
  // The same code as the 30-second poll: invoice, project and request move identically.
  await applyProviderResult(payment.id, {
    status: event.status,
    failureReason: event.failureReason,
    response: { webhook: true, provider, event_id: event.eventId },
  });
  await webhooksRepository.finishEvent(eventRowId, 'processed', null);
  return { outcome: 'processed', paymentId: payment.id };
}

export const webhooksService = {
  /** POST /webhooks/payments/{provider}. */
  async receivePayment(input: {
    provider: string;
    headers: Record<string, string | string[] | undefined>;
    rawBody: Buffer;
    ip: string | null;
    now?: Date;
  }): Promise<{ received: true; event_id: string; outcome: WebhookOutcome }> {
    const adapter = await paymentWebhookAdapter(input.provider);
    if (!adapter) throw new NotFoundError('Unknown payment provider');

    const check = await adapter.verify(input.headers, input.rawBody, input.now ?? new Date());
    if (!check.ok) {
      // Never the body or the signature value: only who and why.
      logger.warn(
        { event: 'webhook.rejected', provider: adapter.name, reason: check.reason, ip: input.ip },
        'Payment webhook refused',
      );
      const [status, code, message] = REJECTIONS[check.reason];
      throw new AppError(status, code, message);
    }

    const parsed = adapter.parse(input.rawBody);
    if (!parsed.ok) {
      logger.warn(
        { event: 'webhook.malformed', provider: adapter.name, ip: input.ip },
        'Payment webhook body is not valid',
      );
      throw new ValidationError('The webhook body is not valid', { issues: parsed.issues });
    }
    const { event } = parsed;
    const base = { received: true as const, event_id: event.eventId };

    // Stored first (unique per provider and event id): a repeat finds the row and stops.
    const row =
      (await webhooksRepository.insertEvent({
        provider: adapter.name,
        eventId: event.eventId,
        eventType: event.eventType,
        payload: event.payload as Prisma.InputJsonValue,
      })) ??
      (await webhooksRepository.claimStale(
        adapter.name,
        event.eventId,
        new Date(Date.now() - STALE_MS),
      ));
    if (!row) {
      logger.info(
        { event: 'webhook.duplicate', provider: adapter.name, event_id: event.eventId },
        'Payment webhook already received',
      );
      return { ...base, outcome: 'duplicate' };
    }

    try {
      const { outcome, paymentId } = await handleEvent(adapter.name, row.id, event, input.ip);
      logger.info(
        {
          event: 'webhook.payment',
          provider: adapter.name,
          event_id: event.eventId,
          outcome,
          payment_id: paymentId,
        },
        'Payment webhook handled',
      );
      return { ...base, outcome };
    } catch (err) {
      // Logged in full here; the provider only learns that the event was received.
      logger.error(
        {
          event: 'webhook.error',
          provider: adapter.name,
          event_id: event.eventId,
          error: safeErrorMessage(err),
        },
        'Payment webhook could not be processed; the poll will catch up',
      );
      await webhooksRepository
        .finishEvent(row.id, 'failed', 'Processing error (see the logs)')
        .catch(() => undefined);
      return { ...base, outcome: 'error' };
    }
  },
};
