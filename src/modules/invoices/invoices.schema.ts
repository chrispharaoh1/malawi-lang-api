import { z } from 'zod';
import { pageQuerySchema, sortParam } from '../../common/pagination.js';

/** CHECK ck_invoices_status (clients never see drafts). */
export const INVOICE_STATUSES = ['issued', 'partially_paid', 'paid', 'overdue', 'void'] as const;

const emptyToUndefined = (value: unknown) =>
  typeof value === 'string' && value.trim() === '' ? undefined : value;

export const invoiceIdParams = z.object({ invoiceId: z.uuid('Not a valid invoice id') });

export const listInvoicesQuery = pageQuerySchema.extend({
  status: z.preprocess(emptyToUndefined, z.enum(INVOICE_STATUSES).optional()),
  /** Only the invoices of this project (still limited to the invoices the caller may see). */
  project_id: z.preprocess(emptyToUndefined, z.uuid('Not a valid project id').optional()),
  sort: sortParam(
    ['created_at', 'issued_at', 'due_at', 'total', 'reference'] as const,
    '-created_at',
  ),
});
export type ListInvoicesQuery = z.infer<typeof listInvoicesQuery>;

export const applyPromoBody = z
  .object({ code: z.string().trim().min(1, 'Enter a promo code').max(30) })
  .strict();
export type ApplyPromoBody = z.infer<typeof applyPromoBody>;
