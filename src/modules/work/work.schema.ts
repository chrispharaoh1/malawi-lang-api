import { z } from 'zod';
import { pageQuerySchema } from '../../common/pagination.js';

const emptyToUndefined = (value: unknown) =>
  typeof value === 'string' && value.trim() === '' ? undefined : value;

export const taskIdParams = z.object({ taskId: z.uuid('Not a valid task id') });

/** Statuses a linguist sees (cancelled tasks are hidden). */
export const WORK_TASK_STATUSES = [
  'queued',
  'in_progress',
  'submitted',
  'returned',
  'approved',
] as const;

/** Open work: still to do or waiting for the linguist. */
export const OPEN_WORK_STATUSES = ['queued', 'in_progress', 'returned'] as const;

export const DUE_FILTERS = ['today', 'overdue', 'week'] as const;

/**
 * Order of GET /work/tasks (Prompt B8): assigned_at_desc (default: the newest assigned first)
 * or due_at_asc (soonest deadline first, no deadline last). The older field sorts (due_at,
 * -due_at, created_at, -created_at) are still accepted. Ties go by id, so pages are stable.
 */
export const WORK_TASK_SORTS = [
  'assigned_at_desc',
  'due_at_asc',
  'due_at',
  '-due_at',
  'created_at',
  '-created_at',
] as const;
export type WorkTaskSort = (typeof WORK_TASK_SORTS)[number];

const statusList = z.preprocess(
  (v) =>
    typeof v === 'string' && v.trim() !== ''
      ? v
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : undefined,
  z.array(z.enum(WORK_TASK_STATUSES)).max(WORK_TASK_STATUSES.length).optional(),
);

export const listWorkTasksQuery = pageQuerySchema
  .extend({
    status: statusList,
    service: z.preprocess(
      emptyToUndefined,
      z
        .string()
        .trim()
        .toLowerCase()
        .regex(/^[a-z0-9_]{1,30}$/, 'Use a service code such as "transcription"')
        .optional(),
    ),
    /** today (due today, Malawi time), overdue, or week (due in the next 7 days). */
    due: z.preprocess(emptyToUndefined, z.enum(DUE_FILTERS).optional()),
    sort: z.preprocess(
      emptyToUndefined,
      z
        .enum(WORK_TASK_SORTS, { message: 'Use assigned_at_desc or due_at_asc' })
        .default('assigned_at_desc'),
    ),
  })
  .strict();
export type ListWorkTasksQuery = z.infer<typeof listWorkTasksQuery>;

/** POST start and submit take no body. */
export const emptyBody = z.object({}).strict();

/** Only the bio: skills, rates, tier and availability are set by staff (or Phase 2). */
export const patchProfileBody = z.object({ bio: z.string().trim().max(2000).nullable() }).strict();
export type PatchProfileBody = z.infer<typeof patchProfileBody>;
