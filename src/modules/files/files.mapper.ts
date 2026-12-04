import type { FileResponse } from './files.schema.js';

interface FileRowForResponse {
  id: string;
  project_id: string | null;
  kind: string;
  original_name: string;
  mime_type: string;
  size_bytes: bigint;
  duration_seconds: { toNumber(): number } | null;
  upload_status: string;
  scan_status: string;
  quality_flags: unknown;
  created_at: Date;
  updated_at: Date;
}

/**
 * Human-readable quality notes from quality_flags.notes (filled by file analysis later).
 * Internals such as the multipart "upload" state are never returned.
 */
function qualityNotes(flags: unknown): string[] {
  if (!flags || typeof flags !== 'object' || Array.isArray(flags)) return [];
  const notes = (flags as Record<string, unknown>).notes;
  return Array.isArray(notes) ? notes.filter((n): n is string => typeof n === 'string') : [];
}

export function toFileResponse(file: FileRowForResponse): FileResponse {
  return {
    id: file.id,
    project_id: file.project_id,
    kind: file.kind,
    name: file.original_name,
    mime_type: file.mime_type,
    size_bytes: Number(file.size_bytes),
    duration_seconds: file.duration_seconds?.toNumber() ?? null,
    upload_status: file.upload_status,
    scan_status: file.scan_status,
    quality_notes: qualityNotes(file.quality_flags),
    created_at: file.created_at.toISOString(),
    updated_at: file.updated_at.toISOString(),
  };
}
