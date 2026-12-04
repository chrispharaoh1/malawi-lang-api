import { AppError } from '../common/errors.js';
import {
  FILE_CATEGORIES,
  FILE_TYPES,
  checkFileType,
  type FileCategory,
  type FileType,
} from '../config/file-types.js';
import { settingsService } from './settings.service.js';

/**
 * Checks the file name's extension AND the declared mime type against config/file-types.ts.
 * Unknown extension, a category not allowed here, or a mime type that does not belong to the
 * extension: 415 UNSUPPORTED_FILE_TYPE.
 */
export function assertAllowedFileType(
  fileName: string,
  mimeType: string,
  allowed: readonly FileCategory[] = FILE_CATEGORIES,
): FileType {
  const result = checkFileType(fileName, mimeType, allowed);
  if (result.ok) return result.type;

  const allowedExtensions = FILE_TYPES.filter((t) => allowed.includes(t.category)).map(
    (t) => t.extension,
  );
  const message =
    result.reason === 'mismatch'
      ? `The file type "${mimeType}" does not match the extension ".${result.extension}"`
      : result.extension
        ? `Files of type ".${result.extension}" cannot be uploaded here`
        : 'The file name needs an extension, such as .mp3 or .docx';
  throw new AppError(415, 'UNSUPPORTED_FILE_TYPE', message, {
    extension: result.extension || null,
    mime_type: mimeType,
    allowed_extensions: allowedExtensions,
  });
}

/** 413 FILE_TOO_LARGE when over `maxBytes` (default: settings "files.max_size_gb"). */
export async function assertFileSize(sizeBytes: number, maxBytes?: number): Promise<void> {
  const limit = maxBytes ?? (await settingsService.maxFileSizeBytes());
  if (sizeBytes > limit) {
    throw new AppError(413, 'FILE_TOO_LARGE', 'The file is larger than the upload limit', {
      size_bytes: sizeBytes,
      max_bytes: limit,
    });
  }
}
