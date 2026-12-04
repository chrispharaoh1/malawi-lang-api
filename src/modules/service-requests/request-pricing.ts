import { type Decimal, roundMoney, type Currency } from '../../common/money.js';
import {
  pricingService,
  type PriceBreakdown,
  type PriceOptions,
} from '../../services/pricing.service.js';

/** What the pricing engine needs from a service request. */
export interface RequestPricingInput {
  serviceCode: string;
  sourceLanguage: string;
  targetLanguage: string | null;
  quantity: Decimal | string;
  turnaround: string | null;
  difficulty: string;
  options: Record<string, unknown>;
  currency: Currency;
}

export interface RequestPrice {
  /** The price rule's unit price in the request currency (4 decimals). */
  unitPrice: Decimal;
  /** Subtotal: base, modifiers, turnaround and minimum charge; no promo or tax. */
  lineTotal: Decimal;
  breakdown: PriceBreakdown;
}

/** The options that price_modifiers conditions look at. */
export function priceOptions(difficulty: string, options: Record<string, unknown>): PriceOptions {
  return {
    difficulty,
    ...(typeof options.speakers === 'number' && { speakers: options.speakers }),
    ...(typeof options.timestamps === 'string' && { timestamps: options.timestamps }),
    ...(typeof options.usage === 'string' && { usage: options.usage }),
  };
}

/** Prices one request with the pricing engine; pricing errors (422) are thrown as they are. */
export async function priceRequest(input: RequestPricingInput): Promise<RequestPrice> {
  const breakdown = await pricingService.estimate({
    service: input.serviceCode,
    sourceLanguage: input.sourceLanguage,
    targetLanguage: input.targetLanguage,
    quantity: input.quantity,
    turnaround: input.turnaround,
    options: priceOptions(input.difficulty, input.options),
    currency: input.currency,
  });
  return {
    unitPrice: breakdown.priceRule.unitPrice.toDecimalPlaces(4),
    lineTotal: roundMoney(breakdown.subtotal),
    breakdown,
  };
}

/** Minutes billed for a file duration: whole minutes, rounded up. */
export function minutesFromDuration(durationSeconds: Decimal | null): Decimal | null {
  if (!durationSeconds || durationSeconds.lte(0)) return null;
  return durationSeconds.div(60).ceil();
}

/** Units measured in minutes of the source file; these services need a file. */
export const FILE_MINUTE_UNITS = new Set(['audio_minute', 'video_minute']);
