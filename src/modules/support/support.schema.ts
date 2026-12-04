import { z } from 'zod';
import { pageQuerySchema, sortParam } from '../../common/pagination.js';

const emptyToUndefined = (value: unknown) =>
  typeof value === 'string' && value.trim() === '' ? undefined : value;

export const TICKET_STATUSES = ['open', 'in_progress', 'waiting', 'resolved', 'closed'] as const;
export const TICKET_CATEGORIES = ['technical', 'billing', 'delivery', 'account', 'other'] as const;

export const ticketIdParams = z.object({ ticketId: z.uuid('Not a valid ticket id') });

export const listTicketsQuery = pageQuerySchema.extend({
  status: z.preprocess(
    emptyToUndefined,
    z.enum(TICKET_STATUSES, { message: `Use one of: ${TICKET_STATUSES.join(', ')}` }).optional(),
  ),
  sort: sortParam(['created_at', 'updated_at', 'status'] as const, '-created_at'),
});
export type ListTicketsQuery = z.infer<typeof listTicketsQuery>;

export const createTicketBody = z
  .object({
    subject: z.string().trim().min(1, 'Subject is required').max(200),
    description: z.string().trim().min(1, 'Please describe the problem').max(5000),
    category: z
      .enum(TICKET_CATEGORIES, { message: `Use one of: ${TICKET_CATEGORIES.join(', ')}` })
      .default('other'),
    project_id: z.uuid('Not a valid project id').nullish(),
  })
  .strict();
export type CreateTicketBody = z.infer<typeof createTicketBody>;

export const replyBody = z
  .object({ body: z.string().trim().min(1, 'The reply cannot be empty').max(5000) })
  .strict();
export type ReplyBody = z.infer<typeof replyBody>;

export const emptyBody = z.object({}).strict();
