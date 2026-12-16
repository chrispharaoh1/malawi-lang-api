import { z } from 'zod';
import { CURRENCIES } from '../../../common/money.js';
import { pageQuerySchema, parseSort } from '../../../common/pagination.js';
import { TASK_TYPES } from '../../../config/pipelines.js';
import { TASK_STATUSES } from '../../../services/status-machine.js';
import { COMMENT_TARGETS, MAX_COMMENT_TEXT, MAX_REVIEW_COMMENTS } from '../../../config/review.js';

const emptyToUndefined = (value: unknown) =>
  typeof value === 'string' && value.trim() === '' ? undefined : value;

export const taskIdParams = z.object({ taskId: z.uuid('Not a valid task id') });

const isoDate = z.preprocess(emptyToUndefined, z.iso.date('Use YYYY-MM-DD').optional());
const dateTime = z.iso
  .datetime({ offset: true, message: 'Use an ISO date and time, e.g. 2026-12-31T17:00:00+02:00' })
  .transform((v) => new Date(v));
const reason = z.string().trim().min(1, 'A reason is required').max(1000);

/** service_requests.priority. */
export const REQUEST_PRIORITIES = ['low', 'normal', 'high', 'urgent'] as const;
export const TASK_SORTS = ['due_at', 'created_at', 'submitted_at'] as const;

const languageCode = z.preprocess(
  emptyToUndefined,
  z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[a-z]{2,3}$/, 'Use a language code such as "ny" or "en"')
    .optional(),
);

const statusList = z.preprocess(
  (v) =>
    typeof v === 'string' && v.trim() !== ''
      ? v
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : undefined,
  z.array(z.enum(TASK_STATUSES)).max(TASK_STATUSES.length).optional(),
);

export const listTasksQuery = pageQuerySchema
  .extend({
    status: statusList,
    task_type: z.preprocess(emptyToUndefined, z.enum(TASK_TYPES).optional()),
    /** An assignee id, or "none" for unassigned tasks. */
    assignee: z.preprocess(
      emptyToUndefined,
      z.union([z.literal('none'), z.uuid('Use a user id or "none"')]).optional(),
    ),
    request: z.preprocess(emptyToUndefined, z.uuid('Not a valid request id').optional()),
    project: z.preprocess(emptyToUndefined, z.uuid('Not a valid project id').optional()),
    service: z.preprocess(
      emptyToUndefined,
      z
        .string()
        .trim()
        .toLowerCase()
        .regex(/^[a-z0-9_]{1,30}$/, 'Use a service code such as "transcription"')
        .optional(),
    ),
    overdue: z.preprocess(emptyToUndefined, z.literal('true').optional()),
    due_from: isoDate,
    due_to: isoDate,
    /** The request's source language code (e.g. "ny"). */
    language_source: languageCode,
    /** The request's target language code (e.g. "en"). */
    language_target: languageCode,
    /** The request's priority. */
    priority: z.preprocess(emptyToUndefined, z.enum(REQUEST_PRIORITIES).optional()),
    /**
     * due_at, created_at or submitted_at ("-" for descending). Default -created_at, except
     * for the review queue (status=submitted alone): submitted_at, oldest first.
     */
    sort: z.preprocess(emptyToUndefined, z.string().max(200).optional()).transform((value, ctx) => {
      if (value === undefined) return undefined;
      try {
        return parseSort(value, TASK_SORTS);
      } catch (err) {
        ctx.addIssue({ code: 'custom', message: (err as Error).message });
        return z.NEVER;
      }
    }),
  })
  .strict();
export type ListTasksQuery = z.infer<typeof listTasksQuery>;

export const generateTasksBody = z.object({}).strict();

export const addTaskBody = z
  .object({
    task_type: z.enum(TASK_TYPES),
    /** Default: after the last task of the request. */
    sequence: z.number().int().min(1).max(100).optional(),
    instructions: z.string().trim().max(5000).nullable().optional(),
    due_at: dateTime.nullable().optional(),
  })
  .strict();
export type AddTaskBody = z.infer<typeof addTaskBody>;

/** tasks.pay_rate numeric(14,4). */
const payRate = z
  .union([z.number(), z.string().trim()])
  .transform((v) => String(v))
  .pipe(z.string().regex(/^\d{1,10}(\.\d{1,4})?$/, 'Use a rate with at most 4 decimals'));

export const patchTaskBody = z
  .object({
    due_at: dateTime.nullable().optional(),
    instructions: z.string().trim().max(5000).nullable().optional(),
    pay_rate: payRate.nullable().optional(),
    pay_unit: z.string().trim().min(1).max(16).nullable().optional(),
    /** The currency of pay_rate and pay_amount (rates from settings are MWK). */
    currency: z.enum(CURRENCIES).optional(),
  })
  .strict()
  .refine((b) => Object.keys(b).length > 0, 'Send at least one field to change');
export type PatchTaskBody = z.infer<typeof patchTaskBody>;

export const assignTaskBody = z
  .object({ assignee_id: z.uuid('Not a valid user id'), reason: reason.optional() })
  .strict();
export type AssignTaskBody = z.infer<typeof assignTaskBody>;

export const reassignTaskBody = z
  .object({ assignee_id: z.uuid('Not a valid user id'), reason })
  .strict();

/**
 * Staff moves (see TASK_TRANSITIONS); returned, cancelled and skipped need a reason.
 * "skipped" is for staff steps (intake_check, deliver): the step is recorded as approved, with
 * "Skipped: <reason>" in its history and a task.skip audit entry.
 */
export const STAFF_TASK_TARGETS = ['approved', 'returned', 'cancelled', 'skipped'] as const;

/** A line comment on returned work: a transcript segment or a subtitle cue of the task. */
const reviewComment = z
  .object({
    target_type: z.enum(COMMENT_TARGETS),
    target_id: z.uuid('Not a valid segment or cue id'),
    text: z.string().trim().min(1, 'Write the comment').max(MAX_COMMENT_TEXT),
  })
  .strict();

export const taskStatusBody = z
  .object({
    to: z.enum(STAFF_TASK_TARGETS),
    reason: reason.optional(),
    /** Only with to "returned": comments on lines of the submitted work. */
    comments: z
      .array(reviewComment)
      .max(MAX_REVIEW_COMMENTS, `At most ${MAX_REVIEW_COMMENTS} comments`)
      .optional(),
  })
  .strict()
  .refine((b) => b.to === 'approved' || b.reason, {
    message: 'A reason is required',
    path: ['reason'],
  })
  .refine((b) => !b.comments?.length || b.to === 'returned', {
    message: 'Line comments can only be sent when returning the work',
    path: ['comments'],
  });
export type TaskStatusBody = z.infer<typeof taskStatusBody>;

/** DELETE /admin/tasks/{id}: the body is optional. */
export const cancelTaskBody = z.object({ reason: reason.optional() }).strict();
export type CancelTaskBody = z.infer<typeof cancelTaskBody>;
