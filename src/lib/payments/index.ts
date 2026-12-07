import { AppError } from '../../common/errors.js';
import { env } from '../../config/env.js';
import { paypalProvider } from './paypal.js';
import type { PaymentProvider, ProviderMethod } from './provider.interface.js';
import { simulatorProvider } from './simulator.js';

export type { PaymentProvider, ProviderMethod } from './provider.interface.js';

export const PROVIDER_METHODS: readonly ProviderMethod[] = [
  'airtel_money',
  'tnm_mpamba',
  'card',
  'paypal',
];

export function isProviderMethod(method: string): method is ProviderMethod {
  return (PROVIDER_METHODS as readonly string[]).includes(method);
}

let override: PaymentProvider | null = null;

/** Tests only: replace the provider (e.g. to count calls). Pass null to restore. */
export function setPaymentProviderForTests(provider: PaymentProvider | null): void {
  override = provider;
}

/**
 * The provider for a method. PayPal: always the PayPal adapter (its own sandbox or live,
 * from the payments.paypal.* settings; tests mock its HTTP calls). Other methods in sandbox:
 * the simulator. Live: the real adapters, which are not written yet (503
 * PROVIDER_NOT_CONFIGURED).
 */
export function paymentProvider(method: ProviderMethod): PaymentProvider {
  if (method === 'paypal') return paypalProvider;
  if (override) return override;
  if (env.PAYMENT_PROVIDER_MODE === 'sandbox') return simulatorProvider;
  // TODO: return the Airtel Money, TNM Mpamba or card adapter once a provider is chosen.
  throw new AppError(
    503,
    'PROVIDER_NOT_CONFIGURED',
    `Payments by ${method.replace('_', ' ')} are not available yet`,
    { method },
  );
}

/** The provider that owns a stored payment (by payments.provider). */
export function providerByName(name: string | null): PaymentProvider | null {
  if (name === paypalProvider.name) return paypalProvider;
  if (override && (name === null || override.name === name)) return override;
  if (name === simulatorProvider.name) return simulatorProvider;
  return null;
}
