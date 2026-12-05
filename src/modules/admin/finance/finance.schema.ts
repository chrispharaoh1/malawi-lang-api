import { z } from 'zod';
import { CURRENCIES } from '../../../common/money.js';
import { pageQuerySchema, sortParam } from '../../../common/pagination.js';

const emptyToUndefined = (value: unknown) => (value === '' || value === null ? undefined : value);
const optional = <T extends z.ZodType>(schema: T) =>
  z.preprocess(emptyToUndefined, schema.optional());

/** Numbers or numeric strings, validated as text so no float rounding happens. */
const decimal = (pattern: RegExp, message: string) =>
  z
    .union([z.number(), z.string().trim()])
    .transform((v) => String(v))
    .pipe(z.string().regex(pattern, message));

/** money numeric(14,2), more than 0. */
const amount = decimal(/^\d{1,12}(\.\d{1,2})?$/, 'Use an amount with at most 2 decimals').refine(
  (v) => Number(v) > 0,
  'The amount must be more than 0',
);
/** invoice_items.quantity numeric(12,3) and unit_price numeric(14,4). */
const quantity = decimal(
  /^\d{1,9}(\.\d{1,3})?$/,
  'Quantity must be a number with at most 3 decimals',
).refine((v) => Number(v) > 0, 'Quantity must be more than 0');
const unitPrice = decimal(
  /^\d{1,10}(\.\d{1,4})?$/,
  'Unit price must be a number with at most 4 decimals',
);
const reason = z.string().trim().min(3, 'Please give a reason').max(1000);
/** Re-authentication when the amount is over finance.approval_threshold_minor (removed by requireReauth). */
const currentPassword = z.string().max(200).optional();

export const INVOICE_STATUSES = [
  'draft',
  'issued',
  'partially_paid',
  'paid',
  'overdue',
  'void',
] as const;
export const PAYMENT_STATUSES = [
  'initiated',
  'pending',
  'confirmed',
  'failed',
  'rejected',
  'refunded',
] as const;
export const PAYMENT_METHODS = [
  'airtel_money',
  'tnm_mpamba',
  'card',
  'bank_transfer',
  'paypal',
  'wallet',
  'cash',
] as const;
export const PROOF_STATUSES = ['pending', 'accepted', 'rejected'] as const;
/** Offline payments staff may record. */
export const RECORDED_METHODS = ['cash', 'bank_transfer'] as const;
export const MAX_INVOICE_ITEMS = 100;

export const invoiceIdParams = z.object({ invoiceId: z.uuid('Not a valid invoice id') });
export const paymentIdParams = z.object({ paymentId: z.uuid('Not a valid payment id') });
export const proofIdParams = z.object({ proofId: z.uuid('Not a valid proof id') });

export const summaryQuery = z
  .object({
    from: optional(z.iso.date('Use YYYY-MM-DD')),
    to: optional(z.iso.date('Use YYYY-MM-DD')),
  })
  .strict()
  .refine((q) => !q.from || !q.to || q.from <= q.to, {
    message: '"from" must be on or before "to"',
    path: ['to'],
  });
export type SummaryQuery = z.infer<typeof summaryQuery>;

export const listInvoicesQuery = pageQuerySchema
  .extend({
    status: optional(z.enum(INVOICE_STATUSES)),
    currency: optional(z.enum(CURRENCIES)),
    project: optional(z.uuid('Not a valid project id')),
    client: optional(z.uuid('Not a valid client id')),
    sort: sortParam(['created_at', 'issued_at', 'due_at', 'total'] as const, '-created_at'),
  })
  .strict();
export type ListInvoicesQuery = z.infer<typeof listInvoicesQuery>;

const lineItem = z
  .object({
    service_request_id: z.uuid('Not a valid service request id').nullable().optional(),
    description: z.string().trim().min(1).max(255),
    quantity,
    unit_price: unitPrice,
  })
  .strict();

/**
 * POST /admin/invoices: a draft invoice for a project, from its accepted quote (quote_id) or
 * from line items (items + currency). Totals and tax are always computed by the API.
 */
export const createInvoiceBody = z
  .object({
    project_id: z.uuid('Not a valid project id'),
    quote_id: z.uuid('Not a valid quote id').optional(),
    currency: z.enum(CURRENCIES).optional(),
    items: z.array(lineItem).min(1).max(MAX_INVOICE_ITEMS).optional(),
  })
  .strict()
  .superRefine((b, ctx) => {
    if (!!b.quote_id === !!b.items) {
      ctx.addIssue({
        code: 'custom',
        message: 'Send either quote_id or items, not both',
        path: ['items'],
      });
    }
    if (b.items && !b.currency) {
      ctx.addIssue({
        code: 'custom',
        message: 'currency is required with items',
        path: ['currency'],
      });
    }
    if (b.quote_id && b.currency) {
      ctx.addIssue({
        code: 'custom',
        message: 'The currency comes from the quote',
        path: ['currency'],
      });
    }
  });
export type CreateInvoiceBody = z.infer<typeof createInvoiceBody>;

export const emptyBody = z.object({}).strict();
export const reasonBody = z.object({ reason }).strict();
export type ReasonBody = z.infer<typeof reasonBody>;

/** POST .../record-payment (Idempotency-Key header required). */
export const recordPaymentBody = z
  .object({
    amount,
    method: z.enum(RECORDED_METHODS, { message: 'Use cash or bank_transfer' }),
    reference: z.string().trim().min(1, 'The receipt or bank reference is required').max(120),
    received_at: z.iso.datetime({ offset: true, message: 'Use an ISO date and time' }),
    current_password: currentPassword,
  })
  .strict();
export type RecordPaymentBody = z.infer<typeof recordPaymentBody>;

export const confirmPaymentBody = z
  .object({ note: z.string().trim().max(1000).optional(), current_password: currentPassword })
  .strict();
export type ConfirmPaymentBody = z.infer<typeof confirmPaymentBody>;

export const acceptProofBody = z.object({ current_password: currentPassword }).strict();

export const listPaymentsQuery = pageQuerySchema
  .extend({
    status: optional(z.enum(PAYMENT_STATUSES)),
    method: optional(z.enum(PAYMENT_METHODS)),
    currency: optional(z.enum(CURRENCIES)),
    invoice: optional(z.uuid('Not a valid invoice id')),
    sort: sortParam(['created_at', 'confirmed_at', 'amount'] as const, '-created_at'),
  })
  .strict();
export type ListPaymentsQuery = z.infer<typeof listPaymentsQuery>;

export const listProofsQuery = pageQuerySchema
  .extend({
    /** Default pending (the review queue). */
    status: z.preprocess(emptyToUndefined, z.enum(PROOF_STATUSES).default('pending')),
    sort: sortParam(['created_at'] as const, 'created_at'),
  })
  .strict();
export type ListProofsQuery = z.infer<typeof listProofsQuery>;
