import { z } from 'zod';
import { pageQuerySchema, sortParam } from '../../common/pagination.js';

export const deliverableIdParams = z.object({
  deliverableId: z.uuid('Not a valid deliverable id'),
});
export const revisionIdParams = z.object({ revisionId: z.uuid('Not a valid revision id') });
export const commentIdParams = z.object({ commentId: z.uuid('Not a valid comment id') });

export const listDeliverablesQuery = pageQuerySchema.extend({
  // Newest version first.
  sort: sortParam(['version', 'created_at'] as const, '-version'),
});
export type ListDeliverablesQuery = z.infer<typeof listDeliverablesQuery>;

export const listRevisionsQuery = pageQuerySchema.extend({
  sort: sortParam(['created_at'] as const, '-created_at'),
});
export type ListRevisionsQuery = z.infer<typeof listRevisionsQuery>;

export const ANCHOR_TYPES = ['timestamp', 'segment', 'cue', 'line', 'page', 'general'] as const;
export const REASON_TYPES = ['error', 'change', 'other'] as const;

/**
 * A comment pinned to a place in the deliverable (revision_comments):
 *  - timestamp: anchor_ms (milliseconds into the audio/video);
 *  - segment, cue, line: anchor_ref (the item's id, a UUID) or anchor_ms (a subtitle cue
 *    is pinned with its start time);
 *  - page: anchor_ms holds the page number (1 or more);
 *  - general: no anchor.
 */
export const commentBody = z
  .object({
    anchor_type: z
      .enum(ANCHOR_TYPES, { message: `Use one of: ${ANCHOR_TYPES.join(', ')}` })
      .default('general'),
    anchor_ms: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullish(),
    anchor_ref: z.uuid('Must be the id (UUID) of the segment, cue or line').nullish(),
    comment: z.string().trim().min(1, 'The comment cannot be empty').max(5000),
  })
  .strict()
  .superRefine((value, ctx) => {
    const hasMs = value.anchor_ms !== undefined && value.anchor_ms !== null;
    const hasRef = value.anchor_ref !== undefined && value.anchor_ref !== null;
    const issue = (path: string, message: string) =>
      ctx.addIssue({ code: 'custom', path: [path], message });
    switch (value.anchor_type) {
      case 'timestamp':
        if (!hasMs) issue('anchor_ms', 'A timestamp comment needs anchor_ms');
        if (hasRef) issue('anchor_ref', 'A timestamp comment uses anchor_ms only');
        break;
      case 'segment':
      case 'cue':
      case 'line':
        if (!hasMs && !hasRef) {
          issue('anchor_ref', `A ${value.anchor_type} comment needs anchor_ref or anchor_ms`);
        }
        break;
      case 'page':
        if (!hasMs || value.anchor_ms! < 1) {
          issue('anchor_ms', 'A page comment needs the page number (1 or more) in anchor_ms');
        }
        if (hasRef) issue('anchor_ref', 'A page comment uses anchor_ms only');
        break;
      default:
        if (hasMs || hasRef)
          issue('anchor_type', 'Choose an anchor type for anchor_ms or anchor_ref');
    }
  });
export type CommentBody = z.infer<typeof commentBody>;

export const createRevisionBody = z
  .object({
    reason_type: z.enum(REASON_TYPES, { message: `Use one of: ${REASON_TYPES.join(', ')}` }),
    summary: z.string().trim().min(1, 'Please describe what should change').max(2000),
    comments: z.array(commentBody).max(100, 'At most 100 comments at once').default([]),
  })
  .strict();
export type CreateRevisionBody = z.infer<typeof createRevisionBody>;

export const patchCommentBody = z
  .object({
    comment: z.string().trim().min(1, 'The comment cannot be empty').max(5000).optional(),
    is_resolved: z.boolean().optional(),
  })
  .strict()
  .refine((b) => b.comment !== undefined || b.is_resolved !== undefined, {
    message: 'Send comment or is_resolved',
  });
export type PatchCommentBody = z.infer<typeof patchCommentBody>;

/** POST bodies that take nothing. */
export const emptyBody = z.object({}).strict();
