import { prisma } from '../lib/prisma.js';
import type {
  ExchangeRateData,
  PriceInput,
  PriceRuleData,
  PricingData,
  TaxRateData,
} from './pricing.service.js';

/** Latest exchange rates, newest first (a handful is plenty to find each pair). */
async function latestExchangeRates(now: Date): Promise<ExchangeRateData[]> {
  const rows = await prisma.exchange_rates.findMany({
    where: { effective_from: { lte: now } },
    orderBy: { effective_from: 'desc' },
    take: 20,
  });
  return rows.map((r) => ({
    baseCurrency: r.base_currency,
    quoteCurrency: r.quote_currency,
    rate: r.rate,
    effectiveFrom: r.effective_from,
  }));
}

async function defaultTaxRates(): Promise<TaxRateData[]> {
  const rows = await prisma.tax_rates.findMany({ where: { is_default: true } });
  return rows.map((t) => ({
    name: t.name,
    ratePercent: t.rate_percent,
    effectiveFrom: t.effective_from,
    effectiveTo: t.effective_to,
  }));
}

export const pricingRepository = {
  latestExchangeRates,
  defaultTaxRates,

  /** Active price rules effective on `today`, for the given services (all when omitted). */
  async findLivePriceRules(today: Date, serviceIds?: string[]) {
    const rows = await prisma.price_rules.findMany({
      where: {
        is_active: true,
        effective_from: { lte: today },
        OR: [{ effective_to: null }, { effective_to: { gte: today } }],
        ...(serviceIds && { service_id: { in: serviceIds } }),
      },
      orderBy: [{ effective_from: 'desc' }, { created_at: 'desc' }],
    });
    return rows.map((r) => ({ serviceId: r.service_id, ...toRuleData(r) }));
  },

  async loadPricingData(input: PriceInput, now: Date, today: Date): Promise<PricingData> {
    const [service, languages, exchangeRates, taxRates, promo] = await Promise.all([
      prisma.services.findFirst({
        where: { code: input.service, is_active: true },
        select: { id: true, code: true, name: true, unit: true },
      }),
      prisma.languages.findMany({
        where: {
          is_active: true,
          code: {
            in: [input.sourceLanguage, input.targetLanguage].filter((c): c is string => !!c),
          },
        },
        select: { id: true, code: true },
      }),
      latestExchangeRates(now),
      defaultTaxRates(),
      input.promoCode
        ? prisma.promo_codes.findFirst({
            where: { code: { equals: input.promoCode, mode: 'insensitive' } },
          })
        : Promise.resolve(null),
    ]);

    const byCode = new Map(languages.map((l) => [l.code, l]));
    const sourceLanguage = byCode.get(input.sourceLanguage) ?? null;
    const targetLanguage = input.targetLanguage ? (byCode.get(input.targetLanguage) ?? null) : null;

    const base: PricingData = {
      now,
      today,
      service,
      sourceLanguage,
      targetLanguage,
      pairSupported: false,
      rules: [],
      modifiers: [],
      turnarounds: [],
      exchangeRates,
      taxRates,
      promo: promo && {
        code: promo.code,
        description: promo.description,
        discountType: promo.discount_type,
        discountValue: promo.discount_value,
        currency: promo.currency,
        minOrder: promo.min_order,
        maxUses: promo.max_uses,
        usedCount: promo.used_count,
        validFrom: promo.valid_from,
        validTo: promo.valid_to,
        appliesTo: promo.applies_to,
        isActive: promo.is_active,
      },
    };
    if (!service || !sourceLanguage) return base;

    const [pair, rules, modifiers, turnarounds] = await Promise.all([
      prisma.service_languages.findFirst({
        where: {
          service_id: service.id,
          is_active: true,
          source_language_id: sourceLanguage.id,
          target_language_id: targetLanguage?.id ?? null,
        },
        select: { id: true },
      }),
      prisma.price_rules.findMany({ where: { service_id: service.id } }),
      prisma.price_modifiers.findMany({
        where: { is_active: true, OR: [{ service_id: null }, { service_id: service.id }] },
        orderBy: { code: 'asc' },
      }),
      prisma.turnaround_options.findMany({
        where: { is_active: true, OR: [{ service_id: null }, { service_id: service.id }] },
      }),
    ]);

    return {
      ...base,
      pairSupported: pair !== null,
      rules: rules.map(toRuleData),
      modifiers: modifiers.map((m) => ({
        code: m.code,
        name: m.name,
        modifierType: m.modifier_type,
        value: m.value,
        condition: m.condition,
      })),
      turnarounds: turnarounds.map((t) => ({
        code: t.code,
        name: t.name,
        hours: t.hours,
        priceMultiplier: t.price_multiplier,
        isDefault: t.is_default,
        serviceSpecific: t.service_id !== null,
      })),
    };
  },
};

function toRuleData(r: {
  id: string;
  source_language_id: string | null;
  target_language_id: string | null;
  currency: string;
  unit_price: PriceRuleData['unitPrice'];
  min_charge: PriceRuleData['minCharge'];
  effective_from: Date;
  effective_to: Date | null;
  is_active: boolean;
  created_at: Date;
}): PriceRuleData {
  return {
    id: r.id,
    sourceLanguageId: r.source_language_id,
    targetLanguageId: r.target_language_id,
    currency: r.currency,
    unitPrice: r.unit_price,
    minCharge: r.min_charge,
    effectiveFrom: r.effective_from,
    effectiveTo: r.effective_to,
    isActive: r.is_active,
    createdAt: r.created_at,
  };
}
