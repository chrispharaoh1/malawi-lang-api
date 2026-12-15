import { z } from 'zod';
import { pageQuerySchema, sortParam } from '../../common/pagination.js';

/** files.kind CHECK values. */
export const FILE_KINDS = [
  'source',
  'deliverable',
  'reference',
  'proof',
  'attachment',
  'asset',
  'recording',
] as const;

export const fileIdParams = z.object({ fileId: z.uuid('Not a valid file id') });
export const projectIdParams = z.object({ projectId: z.uuid('Not a valid project id') });

export const listProjectFilesQuery = pageQuerySchema.extend({
  kind: z.preprocess(
    (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
    z.enum(FILE_KINDS).optional(),
  ),
  sort: sortParam(['created_at', 'original_name', 'size_bytes'] as const, '-created_at'),
});
export type ListProjectFilesQuery = z.infer<typeof listProjectFilesQuery>;

export const renameFileBody = z
  .object({ original_name: z.string().trim().min(1, 'Name is required').max(255) })
  .strict();
export type RenameFileBody = z.infer<typeof renameFileBody>;

/** File details sent to users: never storage keys or upload internals. */
export interface FileResponse {
  id: string;
  project_id: string | null;
  kind: string;
  name: string;
  mime_type: string;
  size_bytes: number;
  duration_seconds: number | null;
  upload_status: string;
  scan_status: string;
  quality_notes: string[];
  created_at: string;
  updated_at: string;
}

export interface SignedUrlResponse {
  url: string;
  expires_in: number;
  expires_at: string;
  file_name: string;
}

/**
 * GET /files/{id}/waveform. waveform is set only when status is "ready"; its url serves the
 * peaks JSON (BBC audiowaveform format version 2: data = [min0, max0, min1, max1, ...],
 * 8-bit values, one pair per samples_per_pixel samples at sample_rate).
 */
export interface WaveformResponse {
  file_id: string;
  status: 'ready' | 'pending' | 'unavailable';
  reason: string | null;
  waveform: {
    format: 'audiowaveform-json-v2';
    channels: 1;
    bits: 8;
    sample_rate: number;
    samples_per_pixel: number;
    samples_per_second: number;
    length: number;
    duration_ms: number;
    url: string;
    expires_in: number;
    expires_at: string;
  } | null;
}
