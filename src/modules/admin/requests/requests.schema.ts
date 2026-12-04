import { z } from 'zod';
import { pageQuerySchema, sortParam } from '../../../common/pagination.js';
import { SERVICE_REQUEST_STATUSES } from '../../../services/status-machine.js';
import { DIFFICULTIES } from '../../service-requests/service-requests.schema.js';

/* CHECK constraints of service_requests (docs/schema.sql). */
export const PRIORITIES = ['low', 'normal', 'high', 'urgent'] as const;
export type Priority = (typeof PRIORITIES)[number];

const emptyToUndefined = (value: unknown) =>
  typeof value === 'string' && value.trim() === '' ? undefined : value;

export const requestIdParams = z.object({ requestId: z.uuid('Not a valid service request id') });

/** A Malawi date (YYYY-MM-DD); ranges are whole days in Malawi time. */
const isoDate = z.preprocess(emptyToUndefined, z.iso.date('Use YYYY-MM-DD').optional());

/** "status=submitted,under_review" or a single status. */
const statusList = z.preprocess(
  (v) =>
    typeof v === 'string' && v.trim() !== ''
      ? v
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : undefined,
  z.array(z.enum(SERVICE_REQUEST_STATUSES)).max(SERVICE_REQUEST_STATUSES.length).optional(),
);

/** Filters shared by the request and project lists. */
export const orderFilters = {
  service: z.preprocess(
    emptyToUndefined,
    z
      .string()
      .trim()
      .toLowerCase()
      .regex(/^[a-z0-9_]{1,30}$/, 'Use a service code such as "transcription"')
      .optional(),
  ),
  /** An officer id, or "none" for unassigned work. */
  assignee: z.preprocess(
    emptyToUndefined,
    z.union([z.literal('none'), z.uuid('Use an officer id or "none"')]).optional(),
  ),
  priority: z.preprocess(emptyToUndefined, z.enum(PRIORITIES).optional()),
  client: z.preprocess(emptyToUndefined, z.uuid('Not a valid client id').optional()),
  due_from: isoDate,
  due_to: isoDate,
  created_from: isoDate,
  created_to: isoDate,
  tag: z.preprocess(emptyToUndefined, z.uuid('Not a valid tag id').optional()),
};

export const listAdminRequestsQuery = pageQuerySchema
  .extend({
    ...orderFilters,
    status: statusList,
    project: z.preprocess(emptyToUndefined, z.uuid('Not a valid project id').optional()),
    sort: sortParam(['created_at', 'due_at', 'priority'] as const, '-created_at'),
  })
  .strict();
export type ListAdminRequestsQuery = z.infer<typeof listAdminRequestsQuery>;

const reason = z.string().trim().min(1, 'A reason is required').max(1000);

/** service_requests.unit_price numeric(14,4). */
const unitPrice = z
  .union([z.number(), z.string().trim()])
  .transform((v) => String(v))
  .pipe(
    z
      .string()
      .regex(/^\d{1,10}(\.\d{1,4})?$/, 'Unit price must be a number with at most 4 decimals'),
  );

/** service_requests.quantity numeric(12,3). */
const quantity = z
  .union([z.number(), z.string().trim()])
  .transform((v) => String(v))
  .pipe(
    z
      .string()
      .regex(/^\d{1,9}(\.\d{1,3})?$/, 'Quantity must be a number with at most 3 decimals')
      .refine((v) => Number(v) > 0, 'Quantity must be more than 0'),
  );

/** Assignment is not edited here: use POST /admin/requests/{id}/assign. */
export const patchAdminRequestBody = z
  .object({
    priority: z.enum(PRIORITIES).optional(),
    difficulty: z.enum(DIFFICULTIES).optional(),
    due_at: z.iso
      .datetime({ offset: true, message: 'Use an ISO date and time' })
      .transform((v) => new Date(v))
      .nullable()
      .optional(),
    unit_price: unitPrice.optional(),
    quantity: quantity.optional(),
  })
  .strict()
  .refine((b) => Object.keys(b).length > 0, 'Send at least one field to change');
export type PatchAdminRequestBody = z.infer<typeof patchAdminRequestBody>;

export const changeStatusBody = z.object({ to: z.enum(SERVICE_REQUEST_STATUSES), reason }).strict();
export type ChangeStatusBody = z.infer<typeof changeStatusBody>;

export const reasonBody = z.object({ reason }).strict();
export type ReasonBody = z.infer<typeof reasonBody>;

export const assignBody = z.object({ officer_id: z.uuid('Not a valid user id') }).strict();
export type AssignBody = z.infer<typeof assignBody>;

export const BULK_ACTIONS = ['assign', 'status', 'priority'] as const;
export const MAX_BULK_IDS = 100;

export const bulkBody = z
  .object({
    ids: z
      .array(z.uuid('Not a valid service request id'))
      .min(1)
      .max(MAX_BULK_IDS)
      .refine((ids) => new Set(ids).size === ids.length, 'Each id may appear only once'),
    action: z.enum(BULK_ACTIONS),
    value: z.string().trim().min(1).max(50),
    reason: reason.optional(),
  })
  .strict()
  .superRefine((body, ctx) => {
    const issue = (path: string, message: string) =>
      ctx.addIssue({ code: 'custom', path: [path], message });
    if (body.action === 'assign' && !z.uuid().safeParse(body.value).success) {
      issue('value', 'For assign, value is the officer id');
    }
    if (body.action === 'status') {
      if (!(SERVICE_REQUEST_STATUSES as readonly string[]).includes(body.value)) {
        issue('value', `For status, use one of: ${SERVICE_REQUEST_STATUSES.join(', ')}`);
      }
      if (!body.reason) issue('reason', 'A reason is required to change status');
    }
    if (body.action === 'priority' && !(PRIORITIES as readonly string[]).includes(body.value)) {
      issue('value', `For priority, use one of: ${PRIORITIES.join(', ')}`);
    }
  });
export type BulkBody = z.infer<typeof bulkBody>;
