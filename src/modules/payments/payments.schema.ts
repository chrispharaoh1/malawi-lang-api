import { z } from 'zod';
import { pageQuerySchema, sortParam } from '../../common/pagination.js';

/** Methods a client may choose (CHECK ck_payments_method also has paypal and cash). */
export const CLIENT_PAYMENT_METHODS = [
  'airtel_money',
  'tnm_mpamba',
  'card',
  'bank_transfer',
  'wallet',
] as const;
export type ClientPaymentMethod = (typeof CLIENT_PAYMENT_METHODS)[number];

export const MOBILE_MONEY_METHODS: readonly string[] = ['airtel_money', 'tnm_mpamba'];

/** CHECK ck_payments_status. */
export const PAYMENT_STATUSES = [
  'initiated',
  'pending',
  'confirmed',
  'failed',
  'rejected',
  'refunded',
] as const;

const emptyToUndefined = (value: unknown) =>
  typeof value === 'string' && value.trim() === '' ? undefined : value;

/**
 * "0991 234 567", "991234567", "265991234567", "00265..." -> "+265991234567".
 * Other countries are not accepted for mobile money.
 */
export function normaliseMalawiPhone(value: string): string {
  const digits = value.replace(/[\s\-().]/g, '');
  if (/^\+265\d+$/.test(digits)) return digits;
  if (/^00265\d+$/.test(digits)) return `+${digits.slice(2)}`;
  if (/^265\d{9}$/.test(digits)) return `+${digits}`;
  if (/^0\d{9}$/.test(digits)) return `+265${digits.slice(1)}`;
  if (/^\d{9}$/.test(digits)) return `+265${digits}`;
  return digits;
}

export const malawiPhoneField = z
  .string()
  .max(30)
  .transform(normaliseMalawiPhone)
  .pipe(
    z
      .string()
      .regex(/^\+265[1-9]\d{8}$/, 'Enter a Malawi number, e.g. 0991234567 or +265991234567'),
  );

/** Money as a string or number with at most 2 decimals; kept as a string (never a float). */
const amountField = z
  .union([z.string(), z.number()])
  .transform((value) => String(value).trim())
  .pipe(z.string().regex(/^\d{1,12}(\.\d{1,2})?$/, 'Use an amount like 1500.00'));

export const startPaymentBody = z
  .object({
    method: z.enum(CLIENT_PAYMENT_METHODS, {
      message: `Use one of: ${CLIENT_PAYMENT_METHODS.join(', ')}`,
    }),
    payer_phone: malawiPhoneField.optional(),
    amount: amountField.optional(),
  })
  .strict()
  .superRefine((body, ctx) => {
    if (MOBILE_MONEY_METHODS.includes(body.method) && !body.payer_phone) {
      ctx.addIssue({
        code: 'custom',
        path: ['payer_phone'],
        message: 'Enter the mobile money number that will pay',
      });
    }
  });
export type StartPaymentBody = z.infer<typeof startPaymentBody>;

export const paymentIdParams = z.object({ paymentId: z.uuid('Not a valid payment id') });

export const listPaymentsQuery = pageQuerySchema.extend({
  status: z.preprocess(emptyToUndefined, z.enum(PAYMENT_STATUSES).optional()),
  invoice_id: z.preprocess(emptyToUndefined, z.uuid('Not a valid invoice id').optional()),
  sort: sortParam(['created_at', 'initiated_at', 'amount'] as const, '-created_at'),
});
export type ListPaymentsQuery = z.infer<typeof listPaymentsQuery>;

export const paymentProofBody = z.object({ file_id: z.uuid('Not a valid file id') }).strict();
export type PaymentProofBody = z.infer<typeof paymentProofBody>;
