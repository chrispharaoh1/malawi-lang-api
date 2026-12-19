import { z } from 'zod';

export const revisionIdParams = z.object({
  revisionId: z.uuid('Not a valid revision id'),
});

/**
 * POST /admin/revisions/{id}/decision. accept: the work the API reopened goes ahead
 * (status in_progress). decline: a reason is required; the client is told and the request
 * returns to delivered. billable (optional, both): marks the revision paid or free.
 */
export const decisionBody = z
  .object({
    decision: z.enum(['accept', 'decline'], { message: 'Use accept or decline' }),
    reason: z.string().trim().min(1, 'Write the reason').max(2000).optional(),
    billable: z.boolean().optional(),
  })
  .strict()
  .refine((b) => b.decision !== 'decline' || b.reason, {
    message: 'A reason is required to decline',
    path: ['reason'],
  });
export type DecisionBody = z.infer<typeof decisionBody>;
