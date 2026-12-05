import { z } from 'zod';

/** files.kind values a client may choose (CHECK also allows deliverable, asset, recording). */
export const CLIENT_UPLOAD_KINDS = ['source', 'reference', 'proof', 'attachment'] as const;
/** Staff may also upload finished work (kind deliverable): hidden from the client until delivered. */
export const STAFF_UPLOAD_KINDS = [...CLIENT_UPLOAD_KINDS, 'deliverable'] as const;

/** S3 allows 10,000 parts; we plan for at most 9,000. */
export const MAX_PARTS = 9000;

export const uploadIdParams = z.object({ uploadId: z.uuid('Not a valid upload id') });

export const startUploadBody = z
  .object({
    file_name: z.string().trim().min(1, 'File name is required').max(255),
    size_bytes: z.number().int().positive('Size must be more than 0').max(Number.MAX_SAFE_INTEGER),
    mime_type: z.string().trim().min(3).max(100),
    project_id: z.uuid('Not a valid project id'),
    kind: z.enum(STAFF_UPLOAD_KINDS, {
      message: `Use one of: ${CLIENT_UPLOAD_KINDS.join(', ')} (staff also: deliverable)`,
    }),
    checksum_sha256: z
      .string()
      .regex(/^[A-Fa-f0-9]{64}$/, 'Must be a SHA-256 hex digest (64 characters)')
      .transform((v) => v.toLowerCase())
      .optional(),
  })
  .strict();
export type StartUploadBody = z.infer<typeof startUploadBody>;

const partNumber = z.number().int().min(1).max(10_000);

export const partUrlsBody = z
  .object({ part_numbers: z.array(partNumber).min(1).max(100) })
  .strict()
  .refine((b) => new Set(b.part_numbers).size === b.part_numbers.length, {
    message: 'Each part number may appear only once',
    path: ['part_numbers'],
  });
export type PartUrlsBody = z.infer<typeof partUrlsBody>;

export const completeUploadBody = z
  .object({
    parts: z
      .array(
        z.object({ part_number: partNumber, etag: z.string().trim().min(1).max(200) }).strict(),
      )
      .min(1)
      .max(10_000),
  })
  .strict()
  .refine((b) => new Set(b.parts.map((p) => p.part_number)).size === b.parts.length, {
    message: 'Each part number may appear only once',
    path: ['parts'],
  });
export type CompleteUploadBody = z.infer<typeof completeUploadBody>;

/** Kept in files.quality_flags.upload while the upload is in progress; removed on completion. */
export interface UploadState {
  storage_upload_id: string;
  part_size: number;
  part_count: number;
  started_at: string;
}
