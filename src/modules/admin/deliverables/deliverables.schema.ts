import { z } from 'zod';
import { EXPORT_FORMATS } from '../../work/transcript-export.js';
import { SUBTITLE_EXPORT_FORMATS } from '../../work/subtitle-export.js';

export const deliverableIdParams = z.object({
  deliverableId: z.uuid('Not a valid deliverable id'),
});

const notes = z.string().trim().max(2000).optional();

/**
 * POST /admin/requests/{id}/deliverables: a draft from a transcript, a subtitle track, or a
 * file staff already uploaded (kind deliverable) to the request's project.
 */
export const createDeliverableBody = z.discriminatedUnion('source', [
  z
    .object({
      source: z.literal('transcript'),
      transcript_id: z.uuid('Not a valid transcript id'),
      format: z.enum(EXPORT_FORMATS),
      /** Defaults to the transcript's own style. */
      style: z.enum(['clean', 'verbatim']).optional(),
      /** txt and docx: the start time before each segment (default true). */
      timestamps: z.boolean().optional(),
      notes,
    })
    .strict(),
  z
    .object({
      source: z.literal('subtitles'),
      track_id: z.uuid('Not a valid track id'),
      format: z.enum(SUBTITLE_EXPORT_FORMATS),
      /** Re-wrap each cue into lines of at most this many characters (words are not split). */
      max_line_length: z.number().int().min(20).max(100).optional(),
      notes,
    })
    .strict(),
  z
    .object({
      source: z.literal('upload'),
      file_id: z.uuid('Not a valid file id'),
      notes,
    })
    .strict(),
]);
export type CreateDeliverableBody = z.infer<typeof createDeliverableBody>;

/**
 * Super admins may publish without the approved review steps (override) or with an unpaid
 * invoice (payment_override), with a reason. message: shown to the client in the
 * deliverable_ready notification and stored with the deliverable (delivery_message).
 */
export const publishBody = z
  .object({
    override: z.literal(true).optional(),
    payment_override: z.literal(true).optional(),
    reason: z.string().trim().min(1).max(1000).optional(),
    message: z.string().trim().min(1, 'Write the message or leave it out').max(2000).optional(),
  })
  .strict()
  .refine((b) => !(b.override || b.payment_override) || b.reason, {
    message: 'A reason is required to override',
    path: ['reason'],
  });
export type PublishBody = z.infer<typeof publishBody>;

/** POST /admin/requests/{id}/deliverables/publish-all: the same options for every draft. */
export const publishAllBody = publishBody;
