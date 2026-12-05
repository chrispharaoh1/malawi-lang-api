import { z } from 'zod';
import { MAX_SEGMENT_TEXT, MAX_SEGMENTS_PER_SAVE } from '../../config/transcripts.js';
import { EXPORT_FORMATS } from './transcript-export.js';

export const transcriptIdParams = z.object({
  transcriptId: z.uuid('Not a valid transcript id'),
});
export const segmentParams = transcriptIdParams.extend({
  segmentId: z.uuid('Not a valid segment id'),
});
export const speakerParams = transcriptIdParams.extend({
  speakerId: z.uuid('Not a valid speaker id'),
});

/** Up to 24 hours of media. */
const ms = z.number().int('Use whole milliseconds').min(0).max(86_400_000);
const text = z.string().max(MAX_SEGMENT_TEXT, `At most ${MAX_SEGMENT_TEXT} characters`);
const speakerId = z.uuid('Not a valid speaker id').nullable();

const startBeforeEnd = (s: { start_ms?: number; end_ms?: number }) =>
  s.start_ms === undefined || s.end_ms === undefined || s.start_ms < s.end_ms;
const startBeforeEndIssue = { message: 'start_ms must be before end_ms', path: ['end_ms'] };

const savedSegment = z
  .object({
    /** Leave out for a new segment. */
    id: z.uuid('Not a valid segment id').optional(),
    seq: z.number().int().min(1).optional(),
    start_ms: ms,
    end_ms: ms,
    text,
    speaker_id: speakerId.optional(),
    is_unclear: z.boolean().optional(),
  })
  .strict()
  .refine(startBeforeEnd, startBeforeEndIssue);

/**
 * PUT .../segments: the whole segment list, in order. Segments with an id are updated, those
 * without are added, and existing segments left out are deleted. seq is optional: when given
 * (on every segment) it must be unique and sets the order; it is stored as 1..n.
 */
export const bulkSaveBody = z
  .object({
    /** The transcript's updated_at the editor started from (from the last GET or save). */
    base_version: z.iso.datetime({ offset: true, message: 'Use the updated_at you last received' }),
    segments: z.array(savedSegment).max(MAX_SEGMENTS_PER_SAVE),
  })
  .strict()
  .superRefine((body, ctx) => {
    const ids = new Set<string>();
    body.segments.forEach((s, i) => {
      if (s.id && ids.has(s.id)) {
        ctx.addIssue({
          code: 'custom',
          message: 'Duplicate segment id',
          path: ['segments', i, 'id'],
        });
      }
      if (s.id) ids.add(s.id);
    });
    const withSeq = body.segments.filter((s) => s.seq !== undefined);
    if (withSeq.length && withSeq.length !== body.segments.length) {
      ctx.addIssue({
        code: 'custom',
        message: 'Give seq on every segment or on none',
        path: ['segments'],
      });
    }
    const seqs = new Set<number>();
    body.segments.forEach((s, i) => {
      if (s.seq === undefined) return;
      if (seqs.has(s.seq)) {
        ctx.addIssue({ code: 'custom', message: 'Duplicate seq', path: ['segments', i, 'seq'] });
      }
      seqs.add(s.seq);
    });
  });
export type BulkSaveBody = z.infer<typeof bulkSaveBody>;

/** POST .../segments: seq is the position (1 = first); left out, the segment goes last. */
export const insertSegmentBody = z
  .object({
    seq: z.number().int().min(1).optional(),
    start_ms: ms,
    end_ms: ms,
    text,
    speaker_id: speakerId.optional(),
    is_unclear: z.boolean().optional(),
  })
  .strict()
  .refine(startBeforeEnd, startBeforeEndIssue);
export type InsertSegmentBody = z.infer<typeof insertSegmentBody>;

export const patchSegmentBody = z
  .object({
    start_ms: ms.optional(),
    end_ms: ms.optional(),
    text: text.optional(),
    speaker_id: speakerId.optional(),
    is_unclear: z.boolean().optional(),
  })
  .strict()
  .refine((b) => Object.keys(b).length > 0, { message: 'Nothing to change' })
  .refine(startBeforeEnd, startBeforeEndIssue);
export type PatchSegmentBody = z.infer<typeof patchSegmentBody>;

export const SPEAKER_GENDERS = ['female', 'male', 'other', 'unknown'] as const;
export const SPEAKER_AGE_RANGES = ['child', 'youth', 'adult', 'older', 'unknown'] as const;

const speakerFields = {
  label: z.string().trim().min(1, 'A label is required').max(40),
  name: z.string().trim().min(1).max(100).nullable(),
  gender: z.enum(SPEAKER_GENDERS).nullable(),
  age_range: z.enum(SPEAKER_AGE_RANGES).nullable(),
};

export const createSpeakerBody = z
  .object({
    label: speakerFields.label,
    name: speakerFields.name.optional(),
    gender: speakerFields.gender.optional(),
    age_range: speakerFields.age_range.optional(),
  })
  .strict();
export type CreateSpeakerBody = z.infer<typeof createSpeakerBody>;

export const patchSpeakerBody = z
  .object({
    label: speakerFields.label.optional(),
    name: speakerFields.name.optional(),
    gender: speakerFields.gender.optional(),
    age_range: speakerFields.age_range.optional(),
  })
  .strict()
  .refine((b) => Object.keys(b).length > 0, { message: 'Nothing to change' });
export type PatchSpeakerBody = z.infer<typeof patchSpeakerBody>;

export const exportQuery = z
  .object({
    format: z.enum(EXPORT_FORMATS),
    /** Defaults to the transcript's own style. */
    style: z.enum(['clean', 'verbatim']).optional(),
  })
  .strict();
export type ExportQuery = z.infer<typeof exportQuery>;
