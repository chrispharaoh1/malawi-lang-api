/**
 * Card gateway adapter: placeholder.
 *
 * The real adapter will be added once a card gateway is chosen. It will implement
 * PaymentProvider from ./provider.interface.ts (hosted checkout page, then status checks and
 * webhooks). Until then, PAYMENT_PROVIDER_MODE=sandbox uses the simulator, and live mode
 * answers 503 PROVIDER_NOT_CONFIGURED for card. No real API calls are written here on purpose.
 */
export {};
