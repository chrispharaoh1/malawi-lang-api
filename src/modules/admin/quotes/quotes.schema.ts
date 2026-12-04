import { z } from 'zod';
import { CURRENCIES } from '../../../common/money.js';
import { pageQuerySchema, sortParam } from '../../../common/pagination.js';

/* CHECK constraints of quotes (docs/schema.sql). */
export const QUOTE_STATUSES = [
  'draft',
  'sent',
  'accepted',
  'declined',
  'expired',
  'superseded',
] as const;
export const MAX_QUOTE_ITEMS = 100;

const emptyToUndefined = (value: unknown) =>
  typeof value === 'string' && value.trim() === '' ? undefined : value;

export const quoteIdParams = z.object({ quoteId: z.uuid('Not a valid quote id') });

export const listAdminQuotesQuery = pageQuerySchema
  .extend({
    status: z.preprocess(emptyToUndefined, z.enum(QUOTE_STATUSES).optional()),
    project: z.preprocess(emptyToUndefined, z.uuid('Not a valid project id').optional()),
    client: z.preprocess(emptyToUndefined, z.uuid('Not a valid client id').optional()),
    currency: z.preprocess(emptyToUndefined, z.enum(CURRENCIES).optional()),
    sort: sortParam(
      ['created_at', 'sent_at', 'valid_until', 'total', 'version'] as const,
      '-created_at',
    ),
  })
  .strict();
export type ListAdminQuotesQuery = z.infer<typeof listAdminQuotesQuery>;

const decimal = (pattern: RegExp, message: string) =>
  z
    .union([z.number(), z.string().trim()])
    .transform((v) => String(v))
    .pipe(z.string().regex(pattern, message));

/** quote_items.quantity numeric(12,3), unit_price numeric(14,4); money numeric(14,2). */
const quantity = decimal(
  /^\d{1,9}(\.\d{1,3})?$/,
  'Quantity must be a number with at most 3 decimals',
).refine((v) => Number(v) > 0, 'Quantity must be more than 0');
const unitPrice = decimal(
  /^\d{1,10}(\.\d{1,4})?$/,
  'Unit price must be a number with at most 4 decimals',
);
const money = decimal(/^\d{1,12}(\.\d{1,2})?$/, 'Use an amount with at most 2 decimals');

const notes = z.string().trim().max(5000).nullable();

export const createQuoteBody = z.object({ notes: notes.optional() }).strict();
export type CreateQuoteBody = z.infer<typeof createQuoteBody>;

/**
 * One line of the edited quote. With `id` it changes an existing line (fields left out keep
 * their value); without, it adds a line, optionally for one of the project's requests
 * (service_request_id) or as an extra charge (no request).
 */
const itemInput = z
  .object({
    id: z.uuid('Not a valid item id').optional(),
    service_request_id: z.uuid('Not a valid service request id').nullable().optional(),
    description: z.string().trim().min(1).max(255).optional(),
    quantity: quantity.optional(),
    unit: z.string().trim().min(1).max(16).optional(),
    unit_price: unitPrice.optional(),
  })
  .strict()
  .superRefine((item, ctx) => {
    if (item.id) return;
    for (const field of ['description', 'quantity', 'unit', 'unit_price'] as const) {
      if (item[field] === undefined) {
        ctx.addIssue({ code: 'custom', path: [field], message: `A new item needs ${field}` });
      }
    }
  });
export type QuoteItemInput = z.infer<typeof itemInput>;

/** Edits a draft. `items`, when sent, is the full list in the new order: lines left out are removed. */
export const patchQuoteBody = z
  .object({
    items: z
      .array(itemInput)
      .max(MAX_QUOTE_ITEMS)
      .refine((items) => {
        const ids = items.flatMap((i) => (i.id ? [i.id] : []));
        return new Set(ids).size === ids.length;
      }, 'Each item id may appear only once')
      .optional(),
    notes: notes.optional(),
    valid_until: z.iso.date('Use YYYY-MM-DD').optional(),
    discount_total: money.optional(),
  })
  .strict()
  .refine((b) => Object.keys(b).length > 0, 'Send at least one field to change');
export type PatchQuoteBody = z.infer<typeof patchQuoteBody>;

export const emptyBody = z.object({}).strict();
