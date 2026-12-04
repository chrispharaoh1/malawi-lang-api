import { logger } from '../../lib/logger.js';
import { failAbandonedPayments } from '../../modules/payments/open-payments.js';
import { pollPendingPayments } from '../../modules/payments/payments.service.js';

/**
 * payment-poll (every 30 seconds): asks the provider about pending mobile money and card
 * payments and applies the result with applyProviderResult; marks abandoned "initiated"
 * payments failed. Safe to run twice. Logs counts only.
 */
export async function paymentPoll() {
  const abandoned = await failAbandonedPayments();
  const { checked, changed } = await pollPendingPayments();
  if (abandoned || changed) {
    logger.info({ event: 'job.payment_poll', checked, changed, abandoned }, 'Payment poll');
  }
  return { checked, changed, abandoned };
}
