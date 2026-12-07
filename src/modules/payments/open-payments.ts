import type { Prisma } from '@prisma/client';
import { AppError } from '../../common/errors.js';
import { recordStatusHistory } from '../../services/status-machine.js';
import { invoicesRepository } from '../invoices/invoices.repository.js';
import { paymentsRepository } from './payments.repository.js';

/** An "initiated" payment the provider never answered for this long is abandoned. */
export const ABANDONED_AFTER_MS = 10 * 60_000;

type OpenPayment = Awaited<ReturnType<typeof invoicesRepository.openPayments>>[number];

/** Why an open payment no longer blocks a new one, or null when it still does. */
function releaseReason(
  payment: OpenPayment,
  now: number,
): 'abandoned' | 'replaced' | 'paypal_replaced' | null {
  if (
    payment.status === 'initiated' &&
    !payment.provider_reference &&
    now - payment.initiated_at.getTime() > ABANDONED_AFTER_MS
  ) {
    return 'abandoned';
  }
  // A bank transfer waits for the client; until a proof is under review it can be replaced.
  if (
    payment.method === 'bank_transfer' &&
    payment.status === 'pending' &&
    !payment.payment_proofs.some((proof) => proof.status === 'pending')
  ) {
    return 'replaced';
  }
  // A PayPal order the payer left (or cancelled) at PayPal: never captured once replaced, so
  // approving it later takes no money (the capture happens only on our side).
  if (payment.method === 'paypal' && payment.status === 'pending') return 'paypal_replaced';
  return null;
}

/**
 * Inside a transaction that holds the invoice lock: marks abandoned and replaceable payments
 * failed ("abandoned" / "replaced"), then throws 409 PAYMENT_IN_PROGRESS (or `blockedCode`)
 * if a payment is still running.
 */
export async function releaseOrBlockOpenPayments(
  tx: Prisma.TransactionClient,
  invoiceId: string,
  changedBy: string | null,
  blocked: { code: string; message: string } = {
    code: 'PAYMENT_IN_PROGRESS',
    message: 'A payment for this invoice is already in progress',
  },
): Promise<void> {
  const now = Date.now();
  for (const payment of await invoicesRepository.openPayments(tx, invoiceId)) {
    const reason = releaseReason(payment, now);
    if (!reason) {
      throw new AppError(409, blocked.code, blocked.message, {
        payment_id: payment.id,
        reference: payment.reference,
        method: payment.method,
        status: payment.status,
      });
    }
    // Replaced PayPal orders are "cancelled" (the payer stopped); others keep "failed".
    const to = reason === 'paypal_replaced' ? 'cancelled' : 'failed';
    const why = reason === 'paypal_replaced' ? 'replaced' : reason;
    const changed = await paymentsRepository.updateIfOpen(tx, payment.id, {
      status: to,
      failure_reason: why,
    });
    if (changed) {
      await recordStatusHistory(tx, 'payment', payment.id, payment.status, to, changedBy, why);
    }
  }
}

/**
 * Marks every "initiated" payment older than 10 minutes with no provider reference as failed
 * ("abandoned"), wherever it is (payment-poll job). Safe to run twice. Returns the count.
 */
export async function failAbandonedPayments(now = Date.now()): Promise<number> {
  let count = 0;
  for (const payment of await paymentsRepository.findAbandoned(
    new Date(now - ABANDONED_AFTER_MS),
  )) {
    await paymentsRepository.transaction(async (tx) => {
      const changed = await paymentsRepository.updateIfOpen(
        tx,
        payment.id,
        { status: 'failed', failure_reason: 'abandoned' },
        ['initiated'],
      );
      if (changed) {
        count += 1;
        await recordStatusHistory(
          tx,
          'payment',
          payment.id,
          'initiated',
          'failed',
          null,
          'abandoned',
        );
      }
    });
  }
  return count;
}
