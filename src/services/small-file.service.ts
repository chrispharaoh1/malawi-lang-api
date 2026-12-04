import { createHash, randomUUID } from 'node:crypto';
import { normaliseMime, type FileCategory } from '../config/file-types.js';
import { displayFileName, storage } from '../lib/storage.js';
import { assertAllowedFileType, assertFileSize } from './file-rules.service.js';
import { queueFileProcessing } from './file-processing.service.js';
import { smallFileRepository } from './small-file.repository.js';

/** A file received in memory by multer. */
export interface ReceivedFile {
  originalname: string;
  mimetype: string;
  size: number;
  buffer: Buffer;
}

/**
 * Stores a small file that came through the API (public form attachments, avatars):
 * checks type and size, puts the object, records a complete files row with its SHA-256,
 * and queues processing (virus scan etc., stub for now).
 */
export async function storeSmallFile(input: {
  file: ReceivedFile;
  allowed: readonly FileCategory[];
  maxBytes: number;
  kind: string;
  projectId: string | null;
  uploadedBy: string | null;
  keyFor: (fileId: string, name: string) => string;
}): Promise<{ id: string; name: string }> {
  assertAllowedFileType(input.file.originalname, input.file.mimetype, input.allowed);
  await assertFileSize(input.file.size, input.maxBytes);

  const id = randomUUID();
  const name = displayFileName(input.file.originalname) || 'file';
  const key = input.keyFor(id, name);
  const mimeType = normaliseMime(input.file.mimetype);

  await storage().putObject(key, input.file.buffer, mimeType);
  try {
    const row = await smallFileRepository.createCompleteFile({
      id,
      projectId: input.projectId,
      uploadedBy: input.uploadedBy,
      kind: input.kind,
      originalName: name,
      storageKey: key,
      mimeType,
      sizeBytes: input.file.size,
      checksum: createHash('sha256').update(input.file.buffer).digest('hex'),
    });
    queueFileProcessing(row.id);
    return { id: row.id, name: row.original_name };
  } catch (err) {
    await storage()
      .deleteObject(key)
      .catch(() => undefined);
    throw err;
  }
}
