import { logger } from '../../lib/logger.js';
import { failAbandonedPayments } from '../../modules/payments/open-payments.js';
import {
  expireStalePayments,
  pollPendingPayments,
} from '../../modules/payments/payments.service.js';

/**
 * payment-poll (every 30 seconds): asks the provider about pending mobile money, card and
 * PayPal payments and applies the result with applyProviderResult (an approved PayPal order is
 * captured); marks abandoned "initiated" payments failed and open payments past expires_at
 * expired. Safe to run twice. Logs counts only.
 */
export async function paymentPoll() {
  const abandoned = await failAbandonedPayments();
  const { checked, changed } = await pollPendingPayments();
  const { expired, confirmed } = await expireStalePayments();
  if (abandoned || changed || expired || confirmed) {
    logger.info(
      { event: 'job.payment_poll', checked, changed, abandoned, expired, confirmed },
      'Payment poll',
    );
  }
  return { checked, changed, abandoned, expired, confirmed };
}
