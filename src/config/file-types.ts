/**
 * The one list of file types the API accepts. An upload must have an allowed extension AND
 * a declared mime type that belongs to that extension; anything else is 415
 * UNSUPPORTED_FILE_TYPE.
 */
export const FILE_CATEGORIES = ['audio', 'video', 'documents', 'images'] as const;
export type FileCategory = (typeof FILE_CATEGORIES)[number];

export interface FileType {
  extension: string;
  category: FileCategory;
  /** Mime types browsers and tools send for this extension. The first is the canonical one. */
  mimeTypes: readonly string[];
}

export const FILE_TYPES: readonly FileType[] = [
  // Audio
  { extension: 'mp3', category: 'audio', mimeTypes: ['audio/mpeg', 'audio/mp3', 'audio/mpeg3'] },
  {
    extension: 'wav',
    category: 'audio',
    mimeTypes: ['audio/wav', 'audio/x-wav', 'audio/wave', 'audio/vnd.wave'],
  },
  { extension: 'm4a', category: 'audio', mimeTypes: ['audio/mp4', 'audio/x-m4a', 'audio/m4a'] },
  { extension: 'aac', category: 'audio', mimeTypes: ['audio/aac', 'audio/x-aac'] },
  { extension: 'ogg', category: 'audio', mimeTypes: ['audio/ogg', 'application/ogg'] },
  { extension: 'flac', category: 'audio', mimeTypes: ['audio/flac', 'audio/x-flac'] },
  { extension: 'wma', category: 'audio', mimeTypes: ['audio/x-ms-wma'] },
  // Video
  { extension: 'mp4', category: 'video', mimeTypes: ['video/mp4'] },
  { extension: 'mov', category: 'video', mimeTypes: ['video/quicktime'] },
  {
    extension: 'avi',
    category: 'video',
    mimeTypes: ['video/x-msvideo', 'video/avi', 'video/msvideo'],
  },
  { extension: 'mkv', category: 'video', mimeTypes: ['video/x-matroska'] },
  { extension: 'webm', category: 'video', mimeTypes: ['video/webm', 'audio/webm'] },
  // Documents
  { extension: 'pdf', category: 'documents', mimeTypes: ['application/pdf'] },
  {
    extension: 'docx',
    category: 'documents',
    mimeTypes: ['application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  },
  { extension: 'txt', category: 'documents', mimeTypes: ['text/plain'] },
  {
    extension: 'srt',
    category: 'documents',
    mimeTypes: ['application/x-subrip', 'text/srt', 'text/plain'],
  },
  { extension: 'vtt', category: 'documents', mimeTypes: ['text/vtt', 'text/plain'] },
  {
    extension: 'csv',
    category: 'documents',
    mimeTypes: ['text/csv', 'application/vnd.ms-excel', 'text/plain'],
  },
  {
    extension: 'xlsx',
    category: 'documents',
    mimeTypes: ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  },
  // Images (avatars, proofs)
  { extension: 'jpg', category: 'images', mimeTypes: ['image/jpeg', 'image/pjpeg'] },
  { extension: 'jpeg', category: 'images', mimeTypes: ['image/jpeg', 'image/pjpeg'] },
  { extension: 'png', category: 'images', mimeTypes: ['image/png'] },
  { extension: 'webp', category: 'images', mimeTypes: ['image/webp'] },
];

/** Extensions per category, e.g. for GET /public/config. */
export function supportedFormats(): Record<FileCategory, string[]> {
  const result = { audio: [], video: [], documents: [], images: [] } as Record<
    FileCategory,
    string[]
  >;
  for (const type of FILE_TYPES) result[type.category].push(type.extension);
  return result;
}

/** Lowercase extension without the dot, or '' when there is none. */
export function extensionOf(fileName: string): string {
  const match = /\.([A-Za-z0-9]{1,10})$/.exec(fileName.trim());
  return match ? match[1].toLowerCase() : '';
}

/** Mime type without parameters, lowercase ("text/plain; charset=utf-8" -> "text/plain"). */
export function normaliseMime(mime: string): string {
  return mime.split(';')[0].trim().toLowerCase();
}

export type FileTypeCheck =
  | { ok: true; type: FileType }
  | { ok: false; reason: 'extension' | 'mismatch' | 'category'; extension: string };

/** Checks the extension and the declared mime type against the list (and allowed categories). */
export function checkFileType(
  fileName: string,
  mimeType: string,
  allowed: readonly FileCategory[] = FILE_CATEGORIES,
): FileTypeCheck {
  const extension = extensionOf(fileName);
  const type = FILE_TYPES.find((t) => t.extension === extension);
  if (!type) return { ok: false, reason: 'extension', extension };
  if (!allowed.includes(type.category)) return { ok: false, reason: 'category', extension };
  if (!type.mimeTypes.includes(normaliseMime(mimeType))) {
    return { ok: false, reason: 'mismatch', extension };
  }
  return { ok: true, type };
}
