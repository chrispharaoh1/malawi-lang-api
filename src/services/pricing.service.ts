/**
 * Pricing engine: turns a service, languages, quantity, turnaround and options into a price
 * breakdown. `calculatePrice` is a pure function over the data it is given (easy to test);
 * `pricingService.estimate` loads that data from the database and calls it.
 *
 * Order of calculation (each line rounded once, see roundMoney in common/money.ts):
 *   1. base          = quantity x unit price
 *   2. modifiers     = percent: base x value / 100; fixed_per_unit: quantity x value; fixed: value
 *   3. turnaround    = (base + modifiers) x (multiplier - 1)
 *   4. minimum       = top-up so the subtotal reaches the price rule's min_charge
 *      subtotal      = base + modifiers + turnaround + minimum
 *   5. discount      = promo: percent of subtotal, or a fixed amount (never more than subtotal)
 *   6. tax           = (subtotal - discount) x default tax rate / 100
 *      total         = subtotal - discount + tax
 *
 * Currency: unit_price and min_charge come from the price rule in the requested currency.
 * If there is none, a rule in another currency (MWK first) is converted with the latest
 * exchange rate and a warning says so. Modifier fixed amounts are stored in MWK and converted
 * the same way. A promo with its own currency only applies to estimates in that currency;
 * a promo without a currency uses the estimate's currency for fixed amounts and min_order.
 *
 * Nothing here writes to the database: promo used_count is only increased by real orders.
 */
import { AppError } from '../common/errors.js';
import { businessToday } from '../common/dates.js';
import {
  Decimal,
  ZERO,
  roundMoney,
  sum,
  type Currency,
  type DecimalValue,
} from '../common/money.js';
import { pricingRepository } from './pricing.repository.js';

/* ------------------------------------------------------------------------- */
/* Types                                                                     */
/* ------------------------------------------------------------------------- */

/** Options matched against price_modifiers.condition. */
export interface PriceOptions {
  difficulty?: string;
  speakers?: number;
  timestamps?: string;
  usage?: string;
}

export interface PriceInput {
  service: string;
  sourceLanguage: string;
  targetLanguage?: string | null;
  quantity: DecimalValue;
  turnaround?: string | null;
  options?: PriceOptions;
  promoCode?: string | null;
  currency?: Currency;
}

export interface PriceRuleData {
  id: string;
  sourceLanguageId: string | null;
  targetLanguageId: string | null;
  currency: string;
  unitPrice: Decimal;
  minCharge: Decimal;
  effectiveFrom: Date;
  effectiveTo: Date | null;
  isActive: boolean;
  createdAt: Date;
}

export interface ModifierData {
  code: string;
  name: string;
  modifierType: string;
  value: Decimal;
  condition: unknown;
}

export interface TurnaroundData {
  code: string;
  name: string;
  hours: number;
  priceMultiplier: Decimal;
  isDefault: boolean;
  /** True for an option that belongs to the service (wins over a general one). */
  serviceSpecific: boolean;
}

export interface ExchangeRateData {
  baseCurrency: string;
  quoteCurrency: string;
  rate: Decimal;
  effectiveFrom: Date;
}

export interface TaxRateData {
  name: string;
  ratePercent: Decimal;
  effectiveFrom: Date;
  effectiveTo: Date | null;
}

export interface PromoData {
  code: string;
  description: string | null;
  discountType: string;
  discountValue: Decimal;
  currency: string | null;
  minOrder: Decimal;
  maxUses: number | null;
  usedCount: number;
  validFrom: Date | null;
  validTo: Date | null;
  appliesTo: unknown;
  isActive: boolean;
}

/** Everything calculatePrice needs; loaded by pricingService.estimate. */
export interface PricingData {
  /** Now (for promo validity) and today's business date (for effective dates). */
  now: Date;
  today: Date;
  service: { id: string; code: string; name: string; unit: string } | null;
  sourceLanguage: { id: string; code: string } | null;
  targetLanguage: { id: string; code: string } | null;
  /** An active service_languages row exists for the pair. */
  pairSupported: boolean;
  /** Price rules of the service (any language, any currency). */
  rules: PriceRuleData[];
  /** Active modifiers for the service or for all services. */
  modifiers: ModifierData[];
  /** Active turnaround options for the service or for all services. */
  turnarounds: TurnaroundData[];
  /** Exchange rates, any order. */
  exchangeRates: ExchangeRateData[];
  /** Tax rows marked is_default. */
  taxRates: TaxRateData[];
  /** The promo row for input.promoCode, or null if not found / not asked. */
  promo: PromoData | null;
}

export interface PriceWarning {
  code: string;
  message: string;
}

export interface ModifierLine {
  code: string;
  name: string;
  modifierType: string;
  value: Decimal;
  amount: Decimal;
}

export interface PriceBreakdown {
  service: { code: string; name: string; unit: string };
  sourceLanguage: string;
  targetLanguage: string | null;
  quantity: Decimal;
  currency: Currency;
  turnaround: { code: string; name: string; hours: number; priceMultiplier: Decimal };
  priceRule: {
    id: string;
    currency: string;
    /** In the estimate currency (converted when needed), full precision. */
    unitPrice: Decimal;
    minCharge: Decimal;
    languageSpecific: boolean;
    exchangeRate: Decimal | null;
  };
  baseAmount: Decimal;
  modifiers: ModifierLine[];
  turnaroundSurcharge: Decimal;
  minimumChargeAdjustment: Decimal;
  subtotal: Decimal;
  discount: { code: string; description: string | null; amount: Decimal } | null;
  tax: { name: string | null; ratePercent: Decimal; amount: Decimal };
  total: Decimal;
  warnings: PriceWarning[];
}

/* ------------------------------------------------------------------------- */
/* Errors                                                                    */
/* ------------------------------------------------------------------------- */

const unprocessable = (
  code: string,
  message: string,
  details: Record<string, unknown> | null = null,
) => new AppError(422, code, message, details);

/* ------------------------------------------------------------------------- */
/* Helpers                                                                   */
/* ------------------------------------------------------------------------- */

/** The default tax rate in effect on `today` (newest first), or null when none is set up. */
export function currentTaxRate(
  rates: readonly TaxRateData[],
  today: Date,
): TaxRateData | null {
  return (
    [...rates]
      .filter((t) => isEffective(t.effectiveFrom, t.effectiveTo, today))
      .sort((a, b) => b.effectiveFrom.getTime() - a.effectiveFrom.getTime())[0] ?? null
  );
}

function isEffective(from: Date, to: Date | null, today: Date): boolean {
  return from <= today && (to === null || to >= today);
}

/** Rate to multiply an amount in `from` by to get `to`, or null when unknown. Latest row wins. */
export function conversionRate(
  rates: readonly ExchangeRateData[],
  from: string,
  to: string,
  now: Date = new Date(),
): Decimal | null {
  if (from === to) return new Decimal(1);
  const usable = rates
    .filter((r) => r.effectiveFrom <= now && r.rate.greaterThan(0))
    .filter(
      (r) =>
        (r.baseCurrency === from && r.quoteCurrency === to) ||
        (r.baseCurrency === to && r.quoteCurrency === from),
    )
    .sort((a, b) => b.effectiveFrom.getTime() - a.effectiveFrom.getTime());
  const latest = usable[0];
  if (!latest) return null;
  // A row says: 1 base = rate quote.
  return latest.baseCurrency === from ? latest.rate : new Decimal(1).dividedBy(latest.rate);
}

/**
 * Whether a modifier's condition matches the options. Keys are option names, with optional
 * suffixes: { "difficulty": "difficult" } (equal), { "speakers_gt": 2 }, _gte, _lt, _lte,
 * { "usage_in": ["broadcast", "tv"] }. Every key must match; {} matches everything.
 */
export function conditionMatches(condition: unknown, options: PriceOptions): boolean {
  if (condition === null || typeof condition !== 'object' || Array.isArray(condition)) return false;
  const values = options as Record<string, unknown>;
  return Object.entries(condition as Record<string, unknown>).every(([key, expected]) => {
    const match = /^(.*)_(gt|gte|lt|lte|in)$/.exec(key);
    const field = match ? match[1] : key;
    const operator = match ? match[2] : 'eq';
    const actual = values[field];
    if (typeof actual !== 'string' && typeof actual !== 'number' && typeof actual !== 'boolean') {
      return false;
    }

    if (operator === 'in') {
      return Array.isArray(expected) && expected.map(String).includes(String(actual));
    }
    if (operator === 'eq') return String(actual) === String(expected);

    const a = Number(actual);
    const e = Number(expected);
    if (!Number.isFinite(a) || !Number.isFinite(e)) return false;
    if (operator === 'gt') return a > e;
    if (operator === 'gte') return a >= e;
    if (operator === 'lt') return a < e;
    return a <= e;
  });
}

/**
 * The rule to use: only active rules effective today; a rule for the exact language pair is
 * preferred over the service default (no languages). Within that set, the requested currency
 * is preferred, then MWK, then any other. Ties: latest effective_from, then newest.
 */
export function selectPriceRule(
  rules: readonly PriceRuleData[],
  pair: { sourceId: string; targetId: string | null },
  currency: string,
  today: Date,
): PriceRuleData | null {
  const live = rules.filter(
    (r) => r.isActive && isEffective(r.effectiveFrom, r.effectiveTo, today),
  );
  const exact = live.filter(
    (r) => r.sourceLanguageId === pair.sourceId && r.targetLanguageId === pair.targetId,
  );
  const fallback = live.filter((r) => r.sourceLanguageId === null && r.targetLanguageId === null);
  const candidates = exact.length ? exact : fallback;

  const rank = (r: PriceRuleData) => (r.currency === currency ? 0 : r.currency === 'MWK' ? 1 : 2);
  return (
    [...candidates].sort(
      (a, b) =>
        rank(a) - rank(b) ||
        b.effectiveFrom.getTime() - a.effectiveFrom.getTime() ||
        b.createdAt.getTime() - a.createdAt.getTime(),
    )[0] ?? null
  );
}

/** The service's own option with the code wins over a general one; no code = the default. */
function selectTurnaround(options: readonly TurnaroundData[], code: string | null | undefined) {
  const ordered = [...options].sort(
    (a, b) => Number(b.serviceSpecific) - Number(a.serviceSpecific),
  );
  if (code) return ordered.find((t) => t.code === code) ?? null;
  return ordered.find((t) => t.isDefault) ?? null;
}

/** The service codes a promo is limited to (applies_to.services), or null for all services. */
export function appliesToServices(appliesTo: unknown): string[] | null {
  if (appliesTo && typeof appliesTo === 'object' && !Array.isArray(appliesTo)) {
    const services = (appliesTo as Record<string, unknown>).services;
    if (Array.isArray(services) && services.length > 0) return services.map(String);
  }
  return null;
}

/** Why the promo cannot be used, or null when it can. */
export function promoProblem(
  promo: PromoData,
  serviceCode: string,
  currency: string,
  subtotal: Decimal,
  now: Date,
): string | null {
  return promoProblemFor(promo, [serviceCode], currency, subtotal, now);
}

/**
 * Like promoProblem for several services (an invoice): the promo must apply to at least one
 * of them; `subtotal` is the amount it applies to (checked against min_order).
 */
export function promoProblemFor(
  promo: PromoData,
  serviceCodes: readonly string[],
  currency: string,
  subtotal: Decimal,
  now: Date,
): string | null {
  if (!promo.isActive) return `Promo code ${promo.code} is not active.`;
  if (promo.validFrom && promo.validFrom > now) return `Promo code ${promo.code} is not valid yet.`;
  if (promo.validTo && promo.validTo < now) return `Promo code ${promo.code} has expired.`;
  if (promo.maxUses !== null && promo.usedCount >= promo.maxUses) {
    return `Promo code ${promo.code} has reached its usage limit.`;
  }
  const services = appliesToServices(promo.appliesTo);
  if (services && !serviceCodes.some((code) => services.includes(code))) {
    return serviceCodes.length === 1
      ? `Promo code ${promo.code} does not apply to this service.`
      : `Promo code ${promo.code} does not apply to these services.`;
  }
  if (promo.currency && promo.currency !== currency) {
    return `Promo code ${promo.code} can only be used for prices in ${promo.currency}.`;
  }
  if (subtotal.lessThan(promo.minOrder)) {
    return `Promo code ${promo.code} needs a minimum order of ${promo.minOrder.toFixed(2)} ${currency}.`;
  }
  return null;
}

/* ------------------------------------------------------------------------- */
/* The calculation                                                           */
/* ------------------------------------------------------------------------- */

export function calculatePrice(input: PriceInput, data: PricingData): PriceBreakdown {
  const currency: Currency = input.currency ?? 'MWK';
  const options = input.options ?? {};
  const warnings: PriceWarning[] = [];
  const quantity = new Decimal(input.quantity);

  if (quantity.lessThanOrEqualTo(0)) {
    throw unprocessable('INVALID_QUANTITY', 'Quantity must be more than 0');
  }
  const service = data.service;
  if (!service) {
    throw unprocessable('SERVICE_NOT_AVAILABLE', `Service "${input.service}" is not available`, {
      service: input.service,
    });
  }
  const source = data.sourceLanguage;
  const target = input.targetLanguage ? data.targetLanguage : null;
  if (!source || (input.targetLanguage && !target) || !data.pairSupported) {
    throw unprocessable(
      'LANGUAGE_PAIR_NOT_SUPPORTED',
      'This service is not offered for the chosen languages',
      {
        service: service.code,
        source_language: input.sourceLanguage,
        target_language: input.targetLanguage ?? null,
      },
    );
  }

  const turnaround = selectTurnaround(data.turnarounds, input.turnaround);
  if (!turnaround) {
    throw unprocessable(
      'TURNAROUND_NOT_AVAILABLE',
      input.turnaround
        ? `Turnaround "${input.turnaround}" is not available for this service`
        : 'No default turnaround is set up for this service',
      { turnaround: input.turnaround ?? null },
    );
  }

  // Price rule and currency.
  const rule = selectPriceRule(
    data.rules,
    { sourceId: source.id, targetId: target?.id ?? null },
    currency,
    data.today,
  );
  if (!rule) {
    throw unprocessable(
      'PRICE_NOT_AVAILABLE',
      'There is no price for this service and language pair yet. Please ask for a quote.',
      { service: service.code },
    );
  }
  let exchangeRate: Decimal | null = null;
  if (rule.currency !== currency) {
    exchangeRate = conversionRate(data.exchangeRates, rule.currency, currency, data.now);
    if (!exchangeRate) {
      throw unprocessable(
        'PRICE_NOT_AVAILABLE',
        `There is no price in ${currency} and no exchange rate to convert from ${rule.currency}`,
        { service: service.code, currency },
      );
    }
    warnings.push({
      code: 'CURRENCY_CONVERTED',
      message: `No ${currency} price is set for this service; converted from ${rule.currency} at the latest exchange rate (1 ${rule.currency} = ${exchangeRate.toSignificantDigits(8).toString()} ${currency}).`,
    });
  }
  const toCurrency = (amount: Decimal) => (exchangeRate ? amount.times(exchangeRate) : amount);
  const unitPrice = toCurrency(rule.unitPrice);
  const minCharge = toCurrency(rule.minCharge);

  // Fixed modifier values are in MWK; converted to the estimate currency.
  const mwkRate = conversionRate(data.exchangeRates, 'MWK', currency, data.now);

  // 1. Base.
  const baseAmount = roundMoney(quantity.times(unitPrice));

  // 2. Modifiers.
  const modifiers: ModifierLine[] = [];
  for (const modifier of data.modifiers) {
    if (!conditionMatches(modifier.condition, options)) continue;
    let amount: Decimal;
    if (modifier.modifierType === 'percent') {
      amount = baseAmount.times(modifier.value).dividedBy(100);
    } else if (modifier.modifierType === 'fixed_per_unit' || modifier.modifierType === 'fixed') {
      if (!mwkRate) {
        warnings.push({
          code: 'MODIFIER_SKIPPED',
          message: `${modifier.name} was not added: no exchange rate from MWK to ${currency}.`,
        });
        continue;
      }
      const value = modifier.value.times(mwkRate);
      amount = modifier.modifierType === 'fixed' ? value : quantity.times(value);
    } else {
      continue;
    }
    modifiers.push({
      code: modifier.code,
      name: modifier.name,
      modifierType: modifier.modifierType,
      value: modifier.value,
      amount: roundMoney(amount),
    });
  }
  const modifierTotal = sum(modifiers.map((m) => m.amount));

  // 3. Turnaround surcharge.
  const turnaroundSurcharge = roundMoney(
    baseAmount.plus(modifierTotal).times(turnaround.priceMultiplier.minus(1)),
  );

  // 4. Minimum charge.
  const beforeMinimum = baseAmount.plus(modifierTotal).plus(turnaroundSurcharge);
  const minimum = roundMoney(minCharge);
  const minimumChargeAdjustment = beforeMinimum.lessThan(minimum)
    ? minimum.minus(beforeMinimum)
    : ZERO;
  if (minimumChargeAdjustment.greaterThan(0)) {
    warnings.push({
      code: 'MINIMUM_CHARGE_APPLIED',
      message: `The minimum charge of ${minimum.toFixed(2)} ${currency} applies.`,
    });
  }
  const subtotal = beforeMinimum.plus(minimumChargeAdjustment);

  // 5. Promo discount. A promo that cannot be used is reported, not an error.
  let discount: PriceBreakdown['discount'] = null;
  if (input.promoCode) {
    const promo = data.promo;
    const problem = promo
      ? promoProblem(promo, service.code, currency, subtotal, data.now)
      : `Promo code ${input.promoCode} was not found.`;
    if (problem || !promo) {
      warnings.push({ code: 'PROMO_NOT_APPLIED', message: problem ?? '' });
    } else {
      const raw =
        promo.discountType === 'percent'
          ? subtotal.times(promo.discountValue).dividedBy(100)
          : promo.discountValue;
      discount = {
        code: promo.code,
        description: promo.description,
        amount: roundMoney(Decimal.min(raw, subtotal)),
      };
    }
  }
  const discountAmount = discount?.amount ?? ZERO;

  // 6. Tax: the default rate effective today; never hard-coded.
  const taxRow =
    [...data.taxRates]
      .filter((t) => isEffective(t.effectiveFrom, t.effectiveTo, data.today))
      .sort((a, b) => b.effectiveFrom.getTime() - a.effectiveFrom.getTime())[0] ?? null;
  if (!taxRow) {
    warnings.push({
      code: 'NO_TAX_RATE',
      message: 'No tax rate is set up, so tax is 0. The final invoice may include tax.',
    });
  }
  const ratePercent = taxRow?.ratePercent ?? ZERO;
  const taxAmount = roundMoney(subtotal.minus(discountAmount).times(ratePercent).dividedBy(100));

  return {
    service: { code: service.code, name: service.name, unit: service.unit },
    sourceLanguage: source.code,
    targetLanguage: target?.code ?? null,
    quantity,
    currency,
    turnaround: {
      code: turnaround.code,
      name: turnaround.name,
      hours: turnaround.hours,
      priceMultiplier: turnaround.priceMultiplier,
    },
    priceRule: {
      id: rule.id,
      currency: rule.currency,
      unitPrice,
      minCharge,
      languageSpecific: rule.sourceLanguageId !== null || rule.targetLanguageId !== null,
      exchangeRate,
    },
    baseAmount,
    modifiers,
    turnaroundSurcharge,
    minimumChargeAdjustment,
    subtotal,
    discount,
    tax: { name: taxRow?.name ?? null, ratePercent, amount: taxAmount },
    total: subtotal.minus(discountAmount).plus(taxAmount),
    warnings,
  };
}

/* ------------------------------------------------------------------------- */
/* Loading                                                                   */
/* ------------------------------------------------------------------------- */

export const pricingService = {
  /** Loads the pricing data for `input` and calculates the breakdown. Read-only. */
  async estimate(input: PriceInput, now: Date = new Date()): Promise<PriceBreakdown> {
    const data = await pricingRepository.loadPricingData(input, now, businessToday(now));
    return calculatePrice(input, data);
  },

  /** Conversion helper for rate cards (latest exchange rate). */
  conversionRate,
  selectPriceRule,
};
