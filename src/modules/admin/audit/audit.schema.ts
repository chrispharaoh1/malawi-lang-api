import { z } from 'zod';
import { pageQuerySchema } from '../../../common/pagination.js';

const emptyToUndefined = (value: unknown) =>
  typeof value === 'string' && value.trim() === '' ? undefined : value;
const optional = <T extends z.ZodType>(schema: T) =>
  z.preprocess(emptyToUndefined, schema.optional());
const day = z.iso.date('Use YYYY-MM-DD');

/** audit_logs.id is a bigint. */
export const logIdParams = z.object({
  logId: z.string().regex(/^[1-9]\d{0,17}$/, 'Not a valid audit log id'),
});

/**
 * Newest first (occurred_at, then id), page-number pagination like the other admin lists.
 * There is no request id column, so there is no request id filter.
 */
export const listAuditLogsQuery = pageQuerySchema
  .pick({ page: true, page_size: true })
  .extend({
    actor: optional(z.uuid('Not a valid user id')),
    /** Matches actions that start with it: "setting." finds every setting change. */
    action: optional(
      z
        .string()
        .trim()
        .max(60)
        .regex(/^[a-z0-9_.]+$/, 'Use lower-case letters, digits, "_" and "."'),
    ),
    entity_type: optional(
      z
        .string()
        .trim()
        .max(30)
        .regex(/^[a-z0-9_]+$/, 'Use lower-case letters, digits and "_"'),
    ),
    entity_id: optional(z.uuid('Not a valid entity id')),
    from: optional(day),
    to: optional(day),
  })
  .strict()
  .refine((q) => !q.from || !q.to || q.from <= q.to, {
    message: '"from" must be on or before "to"',
    path: ['from'],
  });
export type ListAuditLogsQuery = z.infer<typeof listAuditLogsQuery>;
