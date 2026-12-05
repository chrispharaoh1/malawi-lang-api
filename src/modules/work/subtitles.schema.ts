import { z } from 'zod';
import { MAX_CUE_TEXT, MAX_CUES_PER_SAVE } from '../../config/subtitle-rules.js';
import { SUBTITLE_EXPORT_FORMATS } from './subtitle-export.js';

export const trackIdParams = z.object({ trackId: z.uuid('Not a valid track id') });
export const cueParams = trackIdParams.extend({ cueId: z.uuid('Not a valid cue id') });

const ms = z.number().int('Use whole milliseconds').min(0).max(86_400_000);
const text = z.string().max(MAX_CUE_TEXT, `At most ${MAX_CUE_TEXT} characters`);
const startBeforeEnd = (c: { start_ms?: number; end_ms?: number }) =>
  c.start_ms === undefined || c.end_ms === undefined || c.start_ms < c.end_ms;
const startBeforeEndIssue = { message: 'start_ms must be before end_ms', path: ['end_ms'] };

const savedCue = z
  .object({
    /** Leave out for a new cue. */
    id: z.uuid('Not a valid cue id').optional(),
    seq: z.number().int().min(1).optional(),
    start_ms: ms,
    end_ms: ms,
    text,
  })
  .strict()
  .refine(startBeforeEnd, startBeforeEndIssue);

/**
 * PUT .../cues: the whole cue list. Cues with an id are updated, without one added, missing
 * ones deleted. seq is optional; when given (on every cue) the values must be exactly 1..n.
 */
export const bulkCuesBody = z
  .object({
    base_version: z.iso.datetime({ offset: true, message: 'Use the updated_at you last received' }),
    cues: z.array(savedCue).max(MAX_CUES_PER_SAVE),
  })
  .strict()
  .superRefine((body, ctx) => {
    const ids = new Set<string>();
    body.cues.forEach((c, i) => {
      if (c.id && ids.has(c.id)) {
        ctx.addIssue({ code: 'custom', message: 'Duplicate cue id', path: ['cues', i, 'id'] });
      }
      if (c.id) ids.add(c.id);
    });
    const seqs = body.cues.map((c) => c.seq).filter((s): s is number => s !== undefined);
    if (!seqs.length) return;
    if (seqs.length !== body.cues.length) {
      ctx.addIssue({ code: 'custom', message: 'Give seq on every cue or on none', path: ['cues'] });
      return;
    }
    const sorted = [...seqs].sort((a, b) => a - b);
    if (sorted.some((s, i) => s !== i + 1)) {
      ctx.addIssue({
        code: 'custom',
        message: 'seq must be unique and contiguous: 1, 2, 3 ...',
        path: ['cues'],
      });
    }
  });
export type BulkCuesBody = z.infer<typeof bulkCuesBody>;

export const insertCueBody = z
  .object({ seq: z.number().int().min(1).optional(), start_ms: ms, end_ms: ms, text })
  .strict()
  .refine(startBeforeEnd, startBeforeEndIssue);
export type InsertCueBody = z.infer<typeof insertCueBody>;

export const patchCueBody = z
  .object({ start_ms: ms.optional(), end_ms: ms.optional(), text: text.optional() })
  .strict()
  .refine((b) => Object.keys(b).length > 0, { message: 'Nothing to change' })
  .refine(startBeforeEnd, startBeforeEndIssue);
export type PatchCueBody = z.infer<typeof patchCueBody>;

export const checkTrackBody = z.object({}).strict();

export const subtitleExportQuery = z.object({ format: z.enum(SUBTITLE_EXPORT_FORMATS) }).strict();
export type SubtitleExportQuery = z.infer<typeof subtitleExportQuery>;
