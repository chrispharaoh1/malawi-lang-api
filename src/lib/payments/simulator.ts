import { randomBytes } from 'node:crypto';
import { AppError } from '../../common/errors.js';
import { maskPhone } from '../../common/mask.js';
import { env } from '../../config/env.js';
import { logger } from '../logger.js';
import type {
  InitiateInput,
  InitiateResult,
  PaymentProvider,
  StatusResult,
  WebhookResult,
} from './provider.interface.js';

/*
 * Payment simulator (PAYMENT_PROVIDER_MODE=sandbox). No money moves.
 *  - Mobile money: "pending" with a fake reference; confirmed PAYMENT_SIMULATOR_CONFIRM_SECONDS
 *    (default 8) after it started.
 *  - Card: a fake checkout_url; confirmed the same way.
 *  - Payer phones ending in 0000 fail ("insufficient funds").
 * It keeps no state: the start time and the outcome are inside the fake reference
 * (SIM-<t|c>-<started ms>-<S|F>-<random>), so it works across restarts and processes.
 */

const FAIL_REASON = 'Simulated failure: insufficient funds (payer phone ends in 0000)';

function parseReference(ref: string): { startedAt: number; fails: boolean } | null {
  const match = /^SIM-[mc]-(\d{13})-([SF])-[a-f0-9]{16}$/.exec(ref);
  return match ? { startedAt: Number(match[1]), fails: match[2] === 'F' } : null;
}

export const simulatorProvider: PaymentProvider = {
  name: 'simulator',

  initiate(input: InitiateInput): Promise<InitiateResult> {
    const fails = input.method !== 'card' && Boolean(input.payerPhone?.endsWith('0000'));
    const kind = input.method === 'card' ? 'c' : 'm';
    const providerReference = `SIM-${kind}-${Date.now()}-${fails ? 'F' : 'S'}-${randomBytes(8).toString('hex')}`;
    const checkoutUrl =
      input.method === 'card'
        ? `https://simulator.invalid/checkout/${encodeURIComponent(providerReference)}`
        : null;
    logger.info(
      {
        event: 'payment.simulator.initiate',
        payment_id: input.paymentId,
        method: input.method,
        payer_phone: maskPhone(input.payerPhone),
      },
      'Simulated payment started (no money moves)',
    );
    return Promise.resolve({
      status: 'pending',
      providerReference,
      checkoutUrl,
      failureReason: null,
      response: {
        simulator: true,
        message:
          input.method === 'card'
            ? 'Open the checkout page to pay (simulated)'
            : `Approve the payment on the phone ending ${input.payerPhone?.slice(-3) ?? ''} (simulated)`,
        payer_phone: maskPhone(input.payerPhone),
        ...(checkoutUrl && { checkout_url: checkoutUrl }),
      },
    });
  },

  getStatus(providerReference: string): Promise<StatusResult> {
    const parsed = parseReference(providerReference);
    if (!parsed) {
      return Promise.resolve({
        status: 'failed',
        failureReason: 'Unknown simulator reference',
        response: { simulator: true },
      });
    }
    const due = parsed.startedAt + env.PAYMENT_SIMULATOR_CONFIRM_SECONDS * 1000;
    if (Date.now() < due) {
      return Promise.resolve({
        status: 'pending',
        failureReason: null,
        response: { simulator: true },
      });
    }
    return Promise.resolve(
      parsed.fails
        ? { status: 'failed', failureReason: FAIL_REASON, response: { simulator: true } }
        : { status: 'confirmed', failureReason: null, response: { simulator: true } },
    );
  },

  verifyWebhook(): Promise<WebhookResult | null> {
    // TODO: webhooks come in a later step; the simulator is polled instead.
    return Promise.resolve(null);
  },

  refund(): Promise<never> {
    // TODO(phase-2): refunds.
    return Promise.reject(new AppError(501, 'NOT_IMPLEMENTED', 'Refunds are not available yet'));
  },
};
