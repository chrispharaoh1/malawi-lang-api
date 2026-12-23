import { z } from 'zod';
import { CURRENCIES } from '../../../common/money.js';
import { DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE } from '../../../common/pagination.js';
import { GROUP_BY_VALUES, TABLE_KEYS } from './reports.catalogue.js';

const emptyToUndefined = (value: unknown) =>
  typeof value === 'string' && value.trim() === '' ? undefined : value;
const optional = <T extends z.ZodType>(schema: T) =>
  z.preprocess(emptyToUndefined, schema.optional());

/** GET /admin/reports: no parameters. */
export const catalogueQuery = z.object({}).strict();

export const reportParams = z.object({ key: z.string().min(1).max(40) }).strict();

/**
 * GET /admin/reports/{key}. Every parameter of every report; the service refuses the ones the
 * chosen report does not take (400 REPORT_PARAMETER_NOT_SUPPORTED), so nothing is ignored.
 */
export const reportQuery = z
  .object({
    from: optional(z.iso.date('Use YYYY-MM-DD')),
    to: optional(z.iso.date('Use YYYY-MM-DD')),
    group_by: optional(z.enum(GROUP_BY_VALUES)),
    table: optional(z.enum(TABLE_KEYS)),
    format: z.preprocess(emptyToUndefined, z.enum(['json', 'csv']).default('json')),
    page: z.preprocess(emptyToUndefined, z.coerce.number().int().min(1).default(1)),
    page_size: z.preprocess(
      emptyToUndefined,
      z.coerce.number().int().min(1).max(MAX_PAGE_SIZE).default(DEFAULT_PAGE_SIZE),
    ),
    service: optional(z.string().trim().min(1).max(30)),
    source_language: optional(z.string().trim().min(1).max(8)),
    target_language: optional(z.string().trim().min(1).max(8)),
    organisation: optional(z.uuid('Not a valid organisation id')),
    linguist: optional(z.uuid('Not a valid linguist id')),
    status: optional(z.string().trim().min(1).max(30)),
    currency: optional(z.enum(CURRENCIES)),
  })
  .strict()
  .refine((q) => !q.from || !q.to || q.from <= q.to, {
    message: '"from" must be on or before "to"',
    path: ['to'],
  });
export type ReportQuery = z.infer<typeof reportQuery>;
