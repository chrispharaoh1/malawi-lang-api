import { z } from 'zod';
import { pageQuerySchema, sortParam } from '../../common/pagination.js';

const emptyToUndefined = (value: unknown) =>
  typeof value === 'string' && value.trim() === '' ? undefined : value;

export const notificationIdParams = z.object({
  notificationId: z.uuid('Not a valid notification id'),
});

export const listNotificationsQuery = pageQuerySchema.extend({
  is_read: z.preprocess(
    emptyToUndefined,
    z
      .enum(['true', 'false'], { message: 'Use true or false' })
      .transform((v) => v === 'true')
      .optional(),
  ),
  event_type: z.preprocess(
    emptyToUndefined,
    z
      .string()
      .trim()
      .max(60)
      .regex(/^[a-z0-9_]+$/, 'Not a valid event type')
      .optional(),
  ),
  // Newest first.
  sort: sortParam(['created_at'] as const, '-created_at'),
});
export type ListNotificationsQuery = z.infer<typeof listNotificationsQuery>;

/** POST bodies are empty: nothing may be sent. */
export const emptyBody = z.object({}).strict();
