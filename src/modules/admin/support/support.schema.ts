import { z } from 'zod';
import { pageQuerySchema, sortParam } from '../../../common/pagination.js';
import { CURRENCIES } from '../../../common/money.js';
import { MAX_MESSAGE_FILES } from '../../messaging/messaging.schema.js';
import { TICKET_CATEGORIES, TICKET_STATUSES } from '../../support/support.schema.js';

const emptyToUndefined = (value: unknown) =>
  typeof value === 'string' && value.trim() === '' ? undefined : value;
const optional = <T extends z.ZodType>(schema: T) =>
  z.preprocess(emptyToUndefined, schema.optional());
const day = z.iso.date('Use YYYY-MM-DD');
const boolQuery = z.enum(['true', 'false']).transform((v) => v === 'true');
/** A staff user id, "me" (the caller) or "none" (unassigned). */
const assigneeFilter = z.union([z.literal('me'), z.literal('none'), z.uuid('Not a valid user id')]);
const dateRange = <T extends { from?: string; to?: string }>(q: T) =>
  !q.from || !q.to || q.from <= q.to;
const rangeMessage = { message: '"from" must be on or before "to"', path: ['from'] };

export const PRIORITIES = ['low', 'normal', 'high', 'urgent'] as const;
/** Statuses PATCH may set; "resolved" goes through POST .../resolve (sets resolved_at). */
export const PATCHABLE_TICKET_STATUSES = ['open', 'in_progress', 'waiting', 'closed'] as const;
export const ENQUIRY_TYPES = [
  'contact',
  'quote',
  'voice_audition',
  'casting',
  'join_team',
] as const;
export const ENQUIRY_STATUSES = ['new', 'contacted', 'converted', 'closed', 'spam'] as const;
/** Statuses PATCH may set; "converted" only by POST .../convert. */
export const PATCHABLE_ENQUIRY_STATUSES = ['new', 'contacted', 'closed', 'spam'] as const;
/** Enquiry types that can become a client and a project. */
export const CONVERTIBLE_ENQUIRY_TYPES = ['contact', 'quote'] as const;

const messageText = z.string().trim().min(1, 'The message cannot be empty').max(5000);

/* Tickets ------------------------------------------------------------------- */

export const ticketIdParams = z.object({ ticketId: z.uuid('Not a valid ticket id') });

export const listTicketsQuery = pageQuerySchema
  .extend({
    status: optional(z.enum(TICKET_STATUSES)),
    priority: optional(z.enum(PRIORITIES)),
    category: optional(z.enum(TICKET_CATEGORIES)),
    assignee: optional(assigneeFilter),
    from: optional(day),
    to: optional(day),
    sort: sortParam(['created_at', 'updated_at', 'priority', 'status'] as const, '-created_at'),
  })
  .strict()
  .refine(dateRange, rangeMessage);
export type ListTicketsQuery = z.infer<typeof listTicketsQuery>;

export const patchTicketBody = z
  .object({
    priority: z.enum(PRIORITIES).optional(),
    category: z.enum(TICKET_CATEGORIES).optional(),
    status: z.enum(PATCHABLE_TICKET_STATUSES).optional(),
    reason: z.string().trim().max(1000).optional(),
  })
  .strict()
  .refine((b) => b.priority || b.category || b.status, 'Send priority, category or status');
export type PatchTicketBody = z.infer<typeof patchTicketBody>;

/** Support conversations take no attachments yet (same rule as the client side). */
export const ticketMessageBody = z.object({ body: messageText }).strict();
export type TicketMessageBody = z.infer<typeof ticketMessageBody>;

export const assignTicketBody = z
  .object({ assignee_id: z.uuid('Not a valid user id').nullable() })
  .strict();
export type AssignTicketBody = z.infer<typeof assignTicketBody>;

export const resolveTicketBody = z
  .object({ message: z.string().trim().min(1).max(5000).optional() })
  .strict();
export type ResolveTicketBody = z.infer<typeof resolveTicketBody>;

/* Enquiries ----------------------------------------------------------------- */

export const enquiryIdParams = z.object({ enquiryId: z.uuid('Not a valid enquiry id') });

export const listEnquiriesQuery = pageQuerySchema
  .extend({
    status: optional(z.enum(ENQUIRY_STATUSES)),
    enquiry_type: optional(z.enum(ENQUIRY_TYPES)),
    assignee: optional(assigneeFilter),
    from: optional(day),
    to: optional(day),
    sort: sortParam(['created_at', 'status'] as const, '-created_at'),
  })
  .strict()
  .refine(dateRange, rangeMessage);
export type ListEnquiriesQuery = z.infer<typeof listEnquiriesQuery>;

export const patchEnquiryBody = z
  .object({
    status: z.enum(PATCHABLE_ENQUIRY_STATUSES).optional(),
    assigned_to: z.uuid('Not a valid user id').nullable().optional(),
    /** Added as an internal note on the enquiry (never shown to the person who wrote it). */
    note: z.string().trim().min(1).max(2000).optional(),
  })
  .strict()
  .refine(
    (b) => b.status !== undefined || b.assigned_to !== undefined || b.note !== undefined,
    'Send status, assigned_to or note',
  );
export type PatchEnquiryBody = z.infer<typeof patchEnquiryBody>;

export const convertEnquiryBody = z
  .object({
    /** Project title; default: the enquiry subject, else "Enquiry from <name>". */
    title: z.string().trim().min(1).max(200).optional(),
    currency: z.enum(CURRENCIES).optional(),
    /** Language of a new client account (and its invitation). */
    language: z.enum(['en', 'ny']).default('en'),
  })
  .strict();
export type ConvertEnquiryBody = z.infer<typeof convertEnquiryBody>;

/* Conversations ---------------------------------------------------------------- */

export const conversationIdParams = z.object({
  conversationId: z.uuid('Not a valid conversation id'),
});

export const listConversationsQuery = pageQuerySchema
  .extend({
    type: optional(z.enum(['project', 'support'])),
    project: optional(z.uuid('Not a valid project id')),
    assignee: optional(assigneeFilter),
    /** The last message (not counting internal notes) is from the client: staff owe a reply. */
    needs_reply: optional(boolQuery),
    /** Messages the caller has not read (participants only). */
    unread: optional(boolQuery),
  })
  .strict();
export type ListConversationsQuery = z.infer<typeof listConversationsQuery>;

export const staffMessageBody = z
  .object({
    body: messageText,
    file_ids: z
      .array(z.uuid('Not a valid file id'))
      .max(MAX_MESSAGE_FILES, `At most ${MAX_MESSAGE_FILES} files per message`)
      .refine((ids) => new Set(ids).size === ids.length, 'Each file may appear only once')
      .default([]),
    reply_to_id: z.uuid('Not a valid message id').nullish(),
    /** An internal note: staff only, no notification, never shown to clients. */
    internal: z.boolean().default(false),
  })
  .strict();
export type StaffMessageBody = z.infer<typeof staffMessageBody>;
