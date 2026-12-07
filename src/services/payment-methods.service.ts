import { z } from 'zod';
import { AppError } from '../common/errors.js';
import { pickText } from '../common/localize.js';
import { CURRENCIES, type Currency } from '../common/money.js';
import { paypalAvailable } from '../lib/payments/paypal-config.js';
import type { Language } from '../middleware/language.js';
import { settingsService } from './settings.service.js';

/*
 * The payment methods the platform knows, and which of them are offered now.
 *
 * A method's code is a payments.method value (CHECK ck_payments_method). Staff choose the
 * methods, their order, names and logos in settings "payments.methods"; what a method can
 * do (flow, currencies, fields) is fixed here. Used by GET /public/payment-methods,
 * GET /invoices/{id}/payment-options and POST /invoices/{id}/payments, so all three agree.
 *
 *  - flow "phone":    the payer approves on their phone (mobile money); payer_phone required.
 *  - flow "redirect": the payer is sent to the provider's page (card checkout, PayPal).
 *  - flow "bank":     the payer transfers to our bank account and uploads proof.
 *
 * PayPal is USD only and offered only when it is configured (lib/payments/paypal-config.ts).
 * Amounts are never converted: a method is offered for an invoice only in the invoice's
 * currency.
 */

export type PaymentFlow = 'phone' | 'redirect' | 'bank';

export interface PaymentField {
  name: 'payer_phone';
  type: 'phone';
  required: boolean;
  label: string;
}

interface MethodDefinition {
  code: string;
  name: { en: string; ny: string | null };
  flow: PaymentFlow;
  currencies: readonly Currency[];
  /** Body fields POST /invoices/{id}/payments needs besides the method. */
  fields: readonly { name: 'payer_phone'; type: 'phone'; required: boolean; label: { en: string; ny: string | null } }[];
}

const PHONE_FIELD = {
  name: 'payer_phone',
  type: 'phone',
  required: true,
  // TODO(translation): ny text, see docs/translations-todo.md.
  label: { en: 'Mobile money number', ny: null },
} as const;

/** Built-in methods (wallet and cash are not offered to clients). */
export const PAYMENT_METHOD_CATALOGUE: readonly MethodDefinition[] = [
  {
    code: 'airtel_money',
    name: { en: 'Airtel Money', ny: null },
    flow: 'phone',
    currencies: ['MWK'],
    fields: [PHONE_FIELD],
  },
  {
    code: 'tnm_mpamba',
    name: { en: 'TNM Mpamba', ny: null },
    flow: 'phone',
    currencies: ['MWK'],
    fields: [PHONE_FIELD],
  },
  { code: 'card', name: { en: 'Card', ny: null }, flow: 'redirect', currencies: CURRENCIES, fields: [] },
  {
    code: 'bank_transfer',
    name: { en: 'Bank transfer', ny: null },
    flow: 'bank',
    currencies: CURRENCIES,
    fields: [],
  },
  { code: 'paypal', name: { en: 'PayPal', ny: null }, flow: 'redirect', currencies: ['USD'], fields: [] },
];

const byCode = new Map(PAYMENT_METHOD_CATALOGUE.map((m) => [m.code, m]));

/** Offered when settings "payments.methods" is not set. PayPal must be added there. */
const DEFAULT_METHOD_CODES = ['airtel_money', 'tnm_mpamba', 'card', 'bank_transfer'];

/** settings "payments.methods": ["airtel_money", ...] or [{ code, name?, enabled?, ... }]. */
const configuredSchema = z.array(
  z.union([
    z.string().min(1),
    z.object({
      code: z.string().min(1),
      name: z.unknown().optional(),
      enabled: z.boolean().optional(),
      currencies: z.array(z.enum(CURRENCIES)).optional(),
      logo_url: z.string().optional(),
    }),
  ]),
);

export interface OfferedMethod {
  code: string;
  name: string;
  flow: PaymentFlow;
  /** The only currency the method takes, or null when it takes several (see currencies). */
  currency: Currency | null;
  currencies: Currency[];
  requires_payer_phone: boolean;
  fields: PaymentField[];
  logo_url: string | null;
}

async function configuredEntries() {
  const parsed = configuredSchema.safeParse(await settingsService.paymentMethodsValue());
  const entries = parsed.success ? parsed.data : DEFAULT_METHOD_CODES;
  return entries.map((e) => (typeof e === 'string' ? { code: e } : e));
}

/**
 * The methods offered now, in the configured order: enabled, known, and (PayPal) configured.
 * With `currency`, only those that take it.
 */
export async function offeredMethods(input: {
  language: Language;
  currency?: Currency;
}): Promise<OfferedMethod[]> {
  const entries = await configuredEntries();
  const paypalOn = entries.some((e) => e.code === 'paypal') ? await paypalAvailable() : false;
  const result: OfferedMethod[] = [];
  for (const entry of entries) {
    const definition = byCode.get(entry.code);
    if (!definition || entry.enabled === false) continue;
    if (definition.code === 'paypal' && !paypalOn) continue;
    if (result.some((m) => m.code === definition.code)) continue;
    const currencies = definition.currencies.filter(
      (c) => !entry.currencies || entry.currencies.includes(c),
    );
    if (!currencies.length) continue;
    if (input.currency && !currencies.includes(input.currency)) continue;
    result.push({
      code: definition.code,
      name: pickText(entry.name, input.language) ?? pickText(definition.name, input.language)!,
      flow: definition.flow,
      currency: currencies.length === 1 ? currencies[0] : null,
      currencies,
      requires_payer_phone: definition.fields.some((f) => f.name === 'payer_phone' && f.required),
      fields: definition.fields.map((f) => ({
        name: f.name,
        type: f.type,
        required: f.required,
        label: pickText(f.label, input.language)!,
      })),
      logo_url: entry.logo_url ?? null,
    });
  }
  return result;
}

/**
 * The method a client may pay an invoice in `currency` with, or 422 METHOD_NOT_AVAILABLE
 * (unknown code, switched off, PayPal not configured, or not offered in this currency).
 */
export async function methodForPayment(
  code: string,
  currency: Currency,
  language: Language,
): Promise<OfferedMethod> {
  const offered = await offeredMethods({ language, currency });
  const method = offered.find((m) => m.code === code);
  if (!method) {
    throw new AppError(
      422,
      'METHOD_NOT_AVAILABLE',
      `This payment method is not available for ${currency} invoices`,
      { method: code, currency, available_methods: offered.map((m) => m.code) },
    );
  }
  return method;
}

/** Display name of a method code ("bank_transfer" -> "Bank transfer"). */
export function methodName(code: string, language: Language = 'en'): string {
  const definition = byCode.get(code);
  return definition ? pickText(definition.name, language)! : code.replace(/_/g, ' ');
}
