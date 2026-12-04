import { describe, expect, it } from 'vitest';
import { Decimal, type DecimalValue } from '../common/money.js';
import {
  calculatePrice,
  conditionMatches,
  conversionRate,
  type PriceInput,
  type PriceRuleData,
  type PricingData,
  type PromoData,
} from './pricing.service.js';

const D = (v: DecimalValue) => new Decimal(v);
const NOW = new Date('2026-06-15T10:00:00Z');
const TODAY = new Date('2026-06-15T00:00:00Z');
const EN = { id: 'lang-en', code: 'en' };
const NY = { id: 'lang-ny', code: 'ny' };

const rule = (overrides: Partial<PriceRuleData> = {}): PriceRuleData => ({
  id: 'rule-default-mwk',
  sourceLanguageId: null,
  targetLanguageId: null,
  currency: 'MWK',
  unitPrice: D(1000),
  minCharge: D(0),
  effectiveFrom: new Date('2026-01-01T00:00:00Z'),
  effectiveTo: null,
  isActive: true,
  createdAt: new Date('2026-01-01T00:00:00Z'),
  ...overrides,
});

const promo = (overrides: Partial<PromoData> = {}): PromoData => ({
  code: 'SAVE10',
  description: '10% off',
  discountType: 'percent',
  discountValue: D(10),
  currency: null,
  minOrder: D(0),
  maxUses: null,
  usedCount: 0,
  validFrom: null,
  validTo: null,
  appliesTo: {},
  isActive: true,
  ...overrides,
});

const data = (overrides: Partial<PricingData> = {}): PricingData => ({
  now: NOW,
  today: TODAY,
  service: { id: 'svc-1', code: 'transcription', name: 'Transcription', unit: 'audio_minute' },
  sourceLanguage: NY,
  targetLanguage: null,
  pairSupported: true,
  rules: [rule()],
  modifiers: [],
  turnarounds: [
    {
      code: 'standard',
      name: 'Standard',
      hours: 72,
      priceMultiplier: D(1),
      isDefault: true,
      serviceSpecific: false,
    },
    {
      code: 'rush',
      name: 'Rush',
      hours: 24,
      priceMultiplier: D(1.5),
      isDefault: false,
      serviceSpecific: false,
    },
    {
      code: 'urgent',
      name: 'Urgent',
      hours: 8,
      priceMultiplier: D(2),
      isDefault: false,
      serviceSpecific: false,
    },
  ],
  exchangeRates: [],
  taxRates: [
    {
      name: 'VAT',
      ratePercent: D(16.5),
      effectiveFrom: new Date('2026-01-01T00:00:00Z'),
      effectiveTo: null,
    },
  ],
  promo: null,
  ...overrides,
});

const input = (overrides: Partial<PriceInput> = {}): PriceInput => ({
  service: 'transcription',
  sourceLanguage: 'ny',
  quantity: 10,
  ...overrides,
});

const money = (d: Decimal) => d.toFixed(2);
const codes = (warnings: { code: string }[]) => warnings.map((w) => w.code);

describe('calculatePrice', () => {
  it('standard turnaround: base, tax and total', () => {
    const p = calculatePrice(input(), data());
    expect(money(p.baseAmount)).toBe('10000.00');
    expect(money(p.turnaroundSurcharge)).toBe('0.00');
    expect(money(p.subtotal)).toBe('10000.00');
    expect(money(p.tax.amount)).toBe('1650.00');
    expect(money(p.total)).toBe('11650.00');
    expect(p.currency).toBe('MWK');
    expect(p.turnaround.code).toBe('standard');
    expect(p.warnings).toEqual([]);
  });

  it('rush adds 50% as a turnaround surcharge', () => {
    const p = calculatePrice(input({ turnaround: 'rush' }), data({ taxRates: [] }));
    expect(money(p.turnaroundSurcharge)).toBe('5000.00');
    expect(money(p.subtotal)).toBe('15000.00');
  });

  it('urgent doubles the price, including modifiers', () => {
    const p = calculatePrice(
      input({ turnaround: 'urgent', options: { difficulty: 'difficult' } }),
      data({
        taxRates: [],
        modifiers: [
          {
            code: 'difficult_audio',
            name: 'Difficult audio',
            modifierType: 'percent',
            value: D(20),
            condition: { difficulty: 'difficult' },
          },
        ],
      }),
    );
    // base 10000 + 20% = 12000; urgent x2 -> surcharge 12000
    expect(money(p.turnaroundSurcharge)).toBe('12000.00');
    expect(money(p.total)).toBe('24000.00');
  });

  it('a service-specific turnaround option wins over the general one', () => {
    const p = calculatePrice(
      input({ turnaround: 'rush' }),
      data({
        taxRates: [],
        turnarounds: [
          {
            code: 'rush',
            name: 'Rush',
            hours: 24,
            priceMultiplier: D(1.5),
            isDefault: false,
            serviceSpecific: false,
          },
          {
            code: 'rush',
            name: 'Rush (transcription)',
            hours: 24,
            priceMultiplier: D(1.25),
            isDefault: false,
            serviceSpecific: true,
          },
        ],
      }),
    );
    expect(money(p.turnaroundSurcharge)).toBe('2500.00');
  });

  it('percent modifier applies only when its condition matches', () => {
    const modifiers = [
      {
        code: 'difficult_audio',
        name: 'Difficult audio',
        modifierType: 'percent',
        value: D(20),
        condition: { difficulty: 'difficult' },
      },
    ];
    const hard = calculatePrice(
      input({ options: { difficulty: 'difficult' } }),
      data({ modifiers, taxRates: [] }),
    );
    expect(hard.modifiers).toEqual([expect.objectContaining({ code: 'difficult_audio' })]);
    expect(money(hard.modifiers[0].amount)).toBe('2000.00');
    const easy = calculatePrice(
      input({ options: { difficulty: 'standard' } }),
      data({ modifiers, taxRates: [] }),
    );
    expect(easy.modifiers).toEqual([]);
  });

  it('fixed_per_unit and fixed modifiers', () => {
    const p = calculatePrice(
      input({ options: { speakers: 4, timestamps: '30s' } }),
      data({
        taxRates: [],
        modifiers: [
          {
            code: 'extra_speakers',
            name: 'Extra speakers',
            modifierType: 'fixed_per_unit',
            value: D(150),
            condition: { speakers_gt: 2 },
          },
          {
            code: 'setup',
            name: 'Setup fee',
            modifierType: 'fixed',
            value: D(2500),
            condition: {},
          },
          {
            code: 'timestamps_10s',
            name: 'Timestamps 10s',
            modifierType: 'fixed',
            value: D(999),
            condition: { timestamps: '10s' },
          },
        ],
      }),
    );
    expect(p.modifiers.map((m) => [m.code, money(m.amount)])).toEqual([
      ['extra_speakers', '1500.00'],
      ['setup', '2500.00'],
    ]);
    expect(money(p.subtotal)).toBe('14000.00');
  });

  it('minimum charge tops up a small order', () => {
    const p = calculatePrice(
      input({ quantity: 2 }),
      data({ rules: [rule({ minCharge: D(5000) })], taxRates: [] }),
    );
    expect(money(p.baseAmount)).toBe('2000.00');
    expect(money(p.minimumChargeAdjustment)).toBe('3000.00');
    expect(money(p.total)).toBe('5000.00');
    expect(codes(p.warnings)).toContain('MINIMUM_CHARGE_APPLIED');
  });

  it('prefers the exact language-pair rule over the service default', () => {
    const pairRule = rule({
      id: 'pair',
      sourceLanguageId: 'lang-en',
      targetLanguageId: 'lang-ny',
      unitPrice: D(30),
    });
    const p = calculatePrice(
      input({ service: 'translation', sourceLanguage: 'en', targetLanguage: 'ny', quantity: 1000 }),
      data({
        sourceLanguage: EN,
        targetLanguage: NY,
        rules: [rule({ unitPrice: D(20) }), pairRule],
        taxRates: [],
      }),
    );
    expect(p.priceRule).toMatchObject({ id: 'pair', languageSpecific: true });
    expect(money(p.total)).toBe('30000.00');
  });

  it('falls back to the default rule and ignores expired or inactive rules', () => {
    const p = calculatePrice(
      input(),
      data({
        taxRates: [],
        rules: [
          rule({
            id: 'expired',
            sourceLanguageId: 'lang-ny',
            effectiveTo: new Date('2026-05-31T00:00:00Z'),
          }),
          rule({ id: 'inactive', sourceLanguageId: 'lang-ny', isActive: false }),
          rule({ id: 'future', effectiveFrom: new Date('2026-07-01T00:00:00Z'), unitPrice: D(9) }),
          rule({ id: 'default', unitPrice: D(800) }),
        ],
      }),
    );
    expect(p.priceRule.id).toBe('default');
    expect(money(p.baseAmount)).toBe('8000.00');
  });

  it('uses the rule in the requested currency when there is one', () => {
    const p = calculatePrice(
      input({ currency: 'USD' }),
      data({
        rules: [rule(), rule({ id: 'usd', currency: 'USD', unitPrice: D(1.2) })],
        taxRates: [],
      }),
    );
    expect(p.priceRule).toMatchObject({ id: 'usd', exchangeRate: null });
    expect(money(p.total)).toBe('12.00');
    expect(codes(p.warnings)).toEqual(['NO_TAX_RATE']);
  });

  it('converts from MWK with the latest exchange rate and warns', () => {
    const p = calculatePrice(
      input({ currency: 'USD' }),
      data({
        taxRates: [],
        rules: [rule({ unitPrice: D(1750), minCharge: D(3500) })],
        exchangeRates: [
          {
            baseCurrency: 'USD',
            quoteCurrency: 'MWK',
            rate: D(1700),
            effectiveFrom: new Date('2026-01-01T00:00:00Z'),
          },
          {
            baseCurrency: 'USD',
            quoteCurrency: 'MWK',
            rate: D(1750),
            effectiveFrom: new Date('2026-06-01T00:00:00Z'),
          },
        ],
      }),
    );
    expect(p.currency).toBe('USD');
    expect(money(p.priceRule.unitPrice)).toBe('1.00');
    expect(money(p.total)).toBe('10.00');
    expect(codes(p.warnings)).toEqual(['CURRENCY_CONVERTED', 'NO_TAX_RATE']);
  });

  it('no rule in the currency and no exchange rate gives 422 PRICE_NOT_AVAILABLE', () => {
    expect(() => calculatePrice(input({ currency: 'USD' }), data())).toThrow(
      expect.objectContaining({ statusCode: 422, code: 'PRICE_NOT_AVAILABLE' }),
    );
  });

  it('no price rule at all gives 422 PRICE_NOT_AVAILABLE', () => {
    expect(() => calculatePrice(input(), data({ rules: [] }))).toThrow(
      expect.objectContaining({ statusCode: 422, code: 'PRICE_NOT_AVAILABLE' }),
    );
  });

  it('unsupported language pair gives 422 LANGUAGE_PAIR_NOT_SUPPORTED', () => {
    expect(() => calculatePrice(input(), data({ pairSupported: false }))).toThrow(
      expect.objectContaining({ statusCode: 422, code: 'LANGUAGE_PAIR_NOT_SUPPORTED' }),
    );
    expect(() =>
      calculatePrice(input({ targetLanguage: 'xx' }), data({ targetLanguage: null })),
    ).toThrow(expect.objectContaining({ code: 'LANGUAGE_PAIR_NOT_SUPPORTED' }));
  });

  it('unknown turnaround or service gives a clear 422', () => {
    expect(() => calculatePrice(input({ turnaround: 'yesterday' }), data())).toThrow(
      expect.objectContaining({ code: 'TURNAROUND_NOT_AVAILABLE' }),
    );
    expect(() => calculatePrice(input(), data({ service: null }))).toThrow(
      expect.objectContaining({ code: 'SERVICE_NOT_AVAILABLE' }),
    );
  });

  it('valid percent promo: discount before tax', () => {
    const p = calculatePrice(input({ promoCode: 'SAVE10' }), data({ promo: promo() }));
    expect(money(p.discount!.amount)).toBe('1000.00');
    // tax on 9000 at 16.5% = 1485
    expect(money(p.tax.amount)).toBe('1485.00');
    expect(money(p.total)).toBe('10485.00');
  });

  it('fixed promo never takes the price below zero', () => {
    const p = calculatePrice(
      input({ promoCode: 'BIG' }),
      data({
        taxRates: [],
        promo: promo({ code: 'BIG', discountType: 'fixed', discountValue: D(50000) }),
      }),
    );
    expect(money(p.discount!.amount)).toBe('10000.00');
    expect(money(p.total)).toBe('0.00');
  });

  it.each([
    ['not found', null, /not found/],
    ['inactive', promo({ isActive: false }), /not active/],
    ['expired', promo({ validTo: new Date('2026-06-01T00:00:00Z') }), /expired/],
    ['not started', promo({ validFrom: new Date('2026-07-01T00:00:00Z') }), /not valid yet/],
    ['used up', promo({ maxUses: 5, usedCount: 5 }), /usage limit/],
    ['other service', promo({ appliesTo: { services: ['translation'] } }), /does not apply/],
    ['other currency', promo({ currency: 'USD' }), /only be used for prices in USD/],
    ['below minimum order', promo({ minOrder: D(20000) }), /minimum order of 20000.00 MWK/],
  ])(
    'invalid promo (%s) is reported as a warning, the estimate still works',
    (_name, row, reason) => {
      const p = calculatePrice(input({ promoCode: 'SAVE10' }), data({ promo: row }));
      expect(p.discount).toBeNull();
      const warning = p.warnings.find((w) => w.code === 'PROMO_NOT_APPLIED');
      expect(warning?.message).toMatch(reason);
      expect(money(p.total)).toBe('11650.00');
    },
  );

  it('no tax row: tax is 0 with a warning', () => {
    const p = calculatePrice(input(), data({ taxRates: [] }));
    expect(money(p.tax.amount)).toBe('0.00');
    expect(p.tax.name).toBeNull();
    expect(codes(p.warnings)).toEqual(['NO_TAX_RATE']);
  });

  it('tax rows outside their effective dates are ignored', () => {
    const p = calculatePrice(
      input(),
      data({
        taxRates: [
          {
            name: 'Old VAT',
            ratePercent: D(10),
            effectiveFrom: new Date('2020-01-01T00:00:00Z'),
            effectiveTo: new Date('2025-12-31T00:00:00Z'),
          },
        ],
      }),
    );
    expect(codes(p.warnings)).toContain('NO_TAX_RATE');
  });

  it('rounds each line half-up to 2 decimals, and lines add up to the total', () => {
    const p = calculatePrice(
      input({ quantity: '3.33', turnaround: 'rush' }),
      data({
        rules: [rule({ unitPrice: D('0.3333') })],
        taxRates: [
          {
            name: 'VAT',
            ratePercent: D(16.5),
            effectiveFrom: new Date('2026-01-01T00:00:00Z'),
            effectiveTo: null,
          },
        ],
      }),
    );
    // 3.33 x 0.3333 = 1.109889 -> 1.11; rush 0.555 -> 0.56; subtotal 1.67; tax 0.27555 -> 0.28
    expect(money(p.baseAmount)).toBe('1.11');
    expect(money(p.turnaroundSurcharge)).toBe('0.56');
    expect(money(p.subtotal)).toBe('1.67');
    expect(money(p.tax.amount)).toBe('0.28');
    expect(money(p.total)).toBe('1.95');
    expect(p.total.decimalPlaces()).toBeLessThanOrEqual(2);
  });

  it('does not use floating point (0.1 + 0.2 style sums stay exact)', () => {
    const p = calculatePrice(
      input({ quantity: '0.1' }),
      data({
        rules: [rule({ unitPrice: D('0.2') })],
        taxRates: [],
        modifiers: [
          { code: 'tiny', name: 'Tiny', modifierType: 'fixed', value: D('0.1'), condition: {} },
        ],
      }),
    );
    expect(p.subtotal.toString()).toBe('0.12');
  });
});

describe('conditionMatches', () => {
  it('handles equality, comparisons, lists and empty conditions', () => {
    expect(conditionMatches({}, {})).toBe(true);
    expect(conditionMatches({ speakers_gt: 2 }, { speakers: 3 })).toBe(true);
    expect(conditionMatches({ speakers_gt: 2 }, { speakers: 2 })).toBe(false);
    expect(conditionMatches({ speakers_lte: 2 }, { speakers: 2 })).toBe(true);
    expect(conditionMatches({ usage_in: ['broadcast', 'tv'] }, { usage: 'tv' })).toBe(true);
    expect(conditionMatches({ usage: 'broadcast' }, {})).toBe(false);
    expect(conditionMatches(null, {})).toBe(false);
  });
});

describe('conversionRate', () => {
  it('uses the newest row in either direction', () => {
    const rates = [
      {
        baseCurrency: 'MWK',
        quoteCurrency: 'USD',
        rate: D('0.0005'),
        effectiveFrom: new Date('2026-02-01T00:00:00Z'),
      },
      {
        baseCurrency: 'USD',
        quoteCurrency: 'MWK',
        rate: D(1600),
        effectiveFrom: new Date('2026-01-01T00:00:00Z'),
      },
    ];
    expect(conversionRate(rates, 'MWK', 'USD', NOW)!.toString()).toBe('0.0005');
    expect(conversionRate(rates, 'USD', 'MWK', NOW)!.toString()).toBe('2000');
    expect(conversionRate([], 'MWK', 'USD', NOW)).toBeNull();
  });
});
