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
      notes,
    })
    .strict(),
  z
    .object({
      source: z.literal('subtitles'),
      track_id: z.uuid('Not a valid track id'),
      format: z.enum(SUBTITLE_EXPORT_FORMATS),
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

/** Super admins may publish without the approved review steps, with a reason. */
export const publishBody = z
  .object({
    override: z.literal(true).optional(),
    reason: z.string().trim().min(1).max(1000).optional(),
  })
  .strict()
  .refine((b) => !b.override || b.reason, {
    message: 'A reason is required to override',
    path: ['reason'],
  });
export type PublishBody = z.infer<typeof publishBody>;
