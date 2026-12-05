import { z } from 'zod';
import { CURRENCIES } from '../../../common/money.js';
import { pageQuerySchema, sortParam } from '../../../common/pagination.js';

const emptyToUndefined = (value: unknown) => (value === '' || value === null ? undefined : value);
const optional = <T extends z.ZodType>(schema: T) =>
  z.preprocess(emptyToUndefined, schema.optional());
const booleanQuery = z.preprocess(
  (v) => (v === 'true' ? true : v === 'false' ? false : emptyToUndefined(v)),
  z.boolean().optional(),
);

/** Numbers or numeric strings, validated as text (no float rounding). */
const decimal = (pattern: RegExp, message: string) =>
  z
    .union([z.number(), z.string().trim()])
    .transform((v) => String(v))
    .pipe(z.string().regex(pattern, message));

/** price_rules.unit_price numeric(14,4) >= 0; min_charge numeric(14,2) >= 0. */
const unitPrice = decimal(
  /^\d{1,10}(\.\d{1,4})?$/,
  'Use a price of 0 or more with at most 4 decimals',
);
const money = decimal(
  /^\d{1,12}(\.\d{1,2})?$/,
  'Use an amount of 0 or more with at most 2 decimals',
);
const code = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .regex(/^[a-z0-9][a-z0-9_-]*$/, 'Use lower-case letters, digits, "_" or "-"');
/** Same format as the public API's codes. */
const codeField = (max: number) =>
  z
    .string()
    .trim()
    .toLowerCase()
    .max(max)
    .regex(/^[a-z0-9_]+$/, 'Use a code such as "transcription"');
const languageCode = codeField(8);
const serviceCode = codeField(30);
const isoDate = z.iso.date('Use YYYY-MM-DD');

export const serviceIdParams = z.object({ serviceId: z.uuid('Not a valid service id') });
export const languageIdParams = z.object({ languageId: z.uuid('Not a valid language id') });
export const idParams = z.object({ id: z.uuid('Not a valid id') });
export const ruleIdParams = z.object({ ruleId: z.uuid('Not a valid rule id') });

const nothingToChange = { message: 'Nothing to change' };

/* Services and languages ----------------------------------------------------- */

/**
 * code and unit are not editable: price rules, quotes and requests depend on them. A new
 * service (POST /admin/services) is Phase 2.
 */
export const patchServiceBody = z
  .object({
    name: z.string().trim().min(1).max(80).optional(),
    description: z.string().trim().max(2000).nullable().optional(),
    is_active: z.boolean().optional(),
    sort_order: z.number().int().min(0).max(10_000).optional(),
  })
  .strict()
  .refine((b) => Object.keys(b).length > 0, nothingToChange);
export type PatchServiceBody = z.infer<typeof patchServiceBody>;

/** The full list of language pairs; pairs not listed are deactivated (never deleted). */
export const replaceServiceLanguagesBody = z
  .object({
    pairs: z
      .array(
        z
          .object({ source: languageCode, target: languageCode.nullable().default(null) })
          .strict()
          .refine((p) => p.source !== p.target, {
            message: 'Source and target must differ',
            path: ['target'],
          }),
      )
      .max(500),
  })
  .strict()
  .superRefine((b, ctx) => {
    const seen = new Set<string>();
    b.pairs.forEach((p, i) => {
      const key = `${p.source}>${p.target ?? ''}`;
      if (seen.has(key)) {
        ctx.addIssue({ code: 'custom', message: 'Duplicate pair', path: ['pairs', i] });
      }
      seen.add(key);
    });
  });
export type ReplaceServiceLanguagesBody = z.infer<typeof replaceServiceLanguagesBody>;

export const patchLanguageBody = z
  .object({
    name: z.string().trim().min(1).max(60).optional(),
    native_name: z.string().trim().max(60).nullable().optional(),
    is_active: z.boolean().optional(),
    sort_order: z.number().int().min(0).max(10_000).optional(),
    text_direction: z.enum(['ltr', 'rtl']).optional(),
  })
  .strict()
  .refine((b) => Object.keys(b).length > 0, nothingToChange);
export type PatchLanguageBody = z.infer<typeof patchLanguageBody>;

export const listCatalogueQuery = z.object({ active: booleanQuery }).strict();
export type ListCatalogueQuery = z.infer<typeof listCatalogueQuery>;

/* Turnaround options ---------------------------------------------------------- */

/** price_multiplier numeric(5,3): more than 0 and at most 10. */
const multiplier = decimal(
  /^\d{1,2}(\.\d{1,3})?$/,
  'Use a multiplier with at most 3 decimals',
).refine(
  (v) => Number(v) > 0 && Number(v) <= 10,
  'The multiplier must be more than 0 and at most 10',
);

export const listTurnaroundQuery = z
  .object({ service: optional(serviceCode), active: booleanQuery })
  .strict();
export type ListTurnaroundQuery = z.infer<typeof listTurnaroundQuery>;

export const createTurnaroundBody = z
  .object({
    /** A service code, or null/left out for an option every service can use. */
    service: serviceCode.nullable().optional(),
    code: code(20),
    name: z.string().trim().min(1).max(60),
    hours: z
      .number()
      .int()
      .min(1)
      .max(24 * 365),
    price_multiplier: multiplier,
    is_default: z.boolean().default(false),
    is_active: z.boolean().default(true),
  })
  .strict();
export type CreateTurnaroundBody = z.infer<typeof createTurnaroundBody>;

export const patchTurnaroundBody = z
  .object({
    name: z.string().trim().min(1).max(60).optional(),
    hours: z
      .number()
      .int()
      .min(1)
      .max(24 * 365)
      .optional(),
    price_multiplier: multiplier.optional(),
    is_default: z.boolean().optional(),
    is_active: z.boolean().optional(),
  })
  .strict()
  .refine((b) => Object.keys(b).length > 0, nothingToChange);
export type PatchTurnaroundBody = z.infer<typeof patchTurnaroundBody>;

/* Price rules ------------------------------------------------------------------ */

export const listPriceRulesQuery = pageQuerySchema
  .extend({
    service: optional(serviceCode),
    currency: optional(z.enum(CURRENCIES)),
    active: booleanQuery,
    sort: sortParam(['effective_from', 'created_at', 'unit_price'] as const, '-effective_from'),
  })
  .strict();
export type ListPriceRulesQuery = z.infer<typeof listPriceRulesQuery>;

const dateRange = (b: { effective_from?: string; effective_to?: string | null }) =>
  !b.effective_from || !b.effective_to || b.effective_from <= b.effective_to;
const dateRangeIssue = {
  message: 'effective_to must be on or after effective_from',
  path: ['effective_to'],
};

export const createPriceRuleBody = z
  .object({
    service: serviceCode,
    /** Both null: the service's default rule; otherwise a language pair (target null = none). */
    source_language: languageCode.nullable().default(null),
    target_language: languageCode.nullable().default(null),
    currency: z.enum(CURRENCIES, { message: 'Use MWK or USD' }),
    unit_price: unitPrice,
    min_charge: money.default('0'),
    /** Default: today (Malawi). */
    effective_from: isoDate.optional(),
    effective_to: isoDate.nullable().default(null),
    is_active: z.boolean().default(true),
  })
  .strict()
  .refine(dateRange, dateRangeIssue)
  .refine((b) => b.source_language !== null || b.target_language === null, {
    message: 'A target language needs a source language',
    path: ['source_language'],
  });
export type CreatePriceRuleBody = z.infer<typeof createPriceRuleBody>;

/** Service, languages and currency are fixed: make a new rule to change them. */
export const patchPriceRuleBody = z
  .object({
    unit_price: unitPrice.optional(),
    min_charge: money.optional(),
    effective_from: isoDate.optional(),
    effective_to: isoDate.nullable().optional(),
    is_active: z.boolean().optional(),
  })
  .strict()
  .refine((b) => Object.keys(b).length > 0, nothingToChange)
  .refine(dateRange, dateRangeIssue);
export type PatchPriceRuleBody = z.infer<typeof patchPriceRuleBody>;

/* Price modifiers --------------------------------------------------------------- */

export const MODIFIER_TYPES = ['percent', 'fixed_per_unit', 'fixed'] as const;
/** percent: -100 to 100 (% of the base price); fixed and fixed_per_unit: 0 or more, in MWK. */
const modifierValue = decimal(/^-?\d{1,8}(\.\d{1,4})?$/, 'Use a number with at most 4 decimals');
/** Option conditions, e.g. { "difficulty": "difficult" }, { "speakers_gt": 2 }, { "usage_in": ["tv"] }. */
const condition = z
  .record(
    z.string().regex(/^[a-z][a-z0-9_]{0,40}$/, 'Condition keys are option names'),
    z.union([
      z.string().max(100),
      z.number(),
      z.boolean(),
      z.array(z.union([z.string().max(100), z.number()])).max(50),
    ]),
  )
  .refine((c) => Object.keys(c).length <= 20, 'At most 20 conditions');

function checkModifierValue(
  b: { modifier_type?: string; value?: string },
  ctx: z.RefinementCtx,
): void {
  if (b.value === undefined || b.modifier_type === undefined) return;
  const v = Number(b.value);
  if (b.modifier_type === 'percent' && (v < -100 || v > 100)) {
    ctx.addIssue({
      code: 'custom',
      message: 'A percentage must be between -100 and 100',
      path: ['value'],
    });
  }
  if (b.modifier_type !== 'percent' && v < 0) {
    ctx.addIssue({ code: 'custom', message: 'A fixed amount cannot be negative', path: ['value'] });
  }
}

export const listModifiersQuery = z
  .object({ service: optional(serviceCode), active: booleanQuery })
  .strict();
export type ListModifiersQuery = z.infer<typeof listModifiersQuery>;

export const createModifierBody = z
  .object({
    code: code(40),
    name: z.string().trim().min(1).max(100),
    service: serviceCode.nullable().default(null),
    modifier_type: z.enum(MODIFIER_TYPES),
    value: modifierValue,
    condition: condition.default({}),
    is_active: z.boolean().default(true),
  })
  .strict()
  .superRefine(checkModifierValue);
export type CreateModifierBody = z.infer<typeof createModifierBody>;

/** code, service and type are fixed (quotes refer to the code). */
export const patchModifierBody = z
  .object({
    name: z.string().trim().min(1).max(100).optional(),
    value: modifierValue.optional(),
    condition: condition.optional(),
    is_active: z.boolean().optional(),
  })
  .strict()
  .refine((b) => Object.keys(b).length > 0, nothingToChange);
export type PatchModifierBody = z.infer<typeof patchModifierBody>;

/* Exchange rates ------------------------------------------------------------------ */

export const listExchangeRatesQuery = pageQuerySchema
  .extend({
    currency: optional(z.enum(CURRENCIES)),
    sort: sortParam(['effective_from'] as const, '-effective_from'),
  })
  .strict();
export type ListExchangeRatesQuery = z.infer<typeof listExchangeRatesQuery>;

/** "1 base = rate quote". Append-only: a new row is used for new prices from effective_from. */
export const createExchangeRateBody = z
  .object({
    base_currency: z.enum(CURRENCIES, { message: 'Use MWK or USD' }),
    quote_currency: z.enum(CURRENCIES, { message: 'Use MWK or USD' }),
    rate: decimal(/^\d{1,8}(\.\d{1,6})?$/, 'Use a rate with at most 6 decimals').refine(
      (v) => Number(v) > 0,
      'The rate must be more than 0',
    ),
    /** Default: now. Cannot be in the past (history is never rewritten). */
    effective_from: z.iso.datetime({ offset: true }).optional(),
  })
  .strict()
  .refine((b) => b.base_currency !== b.quote_currency, {
    message: 'The two currencies must differ',
    path: ['quote_currency'],
  });
export type CreateExchangeRateBody = z.infer<typeof createExchangeRateBody>;
