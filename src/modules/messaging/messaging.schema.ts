import { z } from 'zod';
import { pageQuerySchema } from '../../common/pagination.js';

const emptyToUndefined = (value: unknown) =>
  typeof value === 'string' && value.trim() === '' ? undefined : value;

export const conversationIdParams = z.object({
  conversationId: z.uuid('Not a valid conversation id'),
});

/** GET /conversations: paginated, newest activity first (fixed order). */
export const listConversationsQuery = pageQuerySchema.pick({ page: true, page_size: true });
export type ListConversationsQuery = z.infer<typeof listConversationsQuery>;

export const DEFAULT_MESSAGE_LIMIT = 30;
export const MAX_MESSAGE_LIMIT = 100;

/**
 * Cursor pagination for messages: the newest page first; `before` is the next_cursor of the
 * previous page and returns older messages.
 */
export const listMessagesQuery = z
  .object({
    before: z.preprocess(emptyToUndefined, z.string().max(500).optional()),
    limit: z.preprocess(
      emptyToUndefined,
      z.coerce.number().int().min(1).max(MAX_MESSAGE_LIMIT).default(DEFAULT_MESSAGE_LIMIT),
    ),
  })
  .strict();
export type ListMessagesQuery = z.infer<typeof listMessagesQuery>;

export const MAX_MESSAGE_FILES = 5;

export const sendMessageBody = z
  .object({
    body: z.string().trim().min(1, 'The message cannot be empty').max(5000),
    file_ids: z
      .array(z.uuid('Not a valid file id'))
      .max(MAX_MESSAGE_FILES, `At most ${MAX_MESSAGE_FILES} files per message`)
      .refine((ids) => new Set(ids).size === ids.length, 'Each file may appear only once')
      .default([]),
    reply_to_id: z.uuid('Not a valid message id').nullish(),
  })
  .strict();
export type SendMessageBody = z.infer<typeof sendMessageBody>;

export const emptyBody = z.object({}).strict();
