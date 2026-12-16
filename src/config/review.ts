/*
 * Quality review rules (POST /admin/tasks/{id}/status with to "returned"). Change here.
 */

/** Line comments sent with a returned task: at most this many. */
export const MAX_REVIEW_COMMENTS = 50;
/** Longest text of one line comment (characters). */
export const MAX_COMMENT_TEXT = 1000;
/** What a line comment points at: a transcript segment or a subtitle cue. */
export const COMMENT_TARGETS = ['segment', 'cue'] as const;
