import { prisma } from '../lib/prisma.js';

export const smallFileRepository = {
  createCompleteFile(data: {
    id: string;
    projectId: string | null;
    uploadedBy: string | null;
    kind: string;
    originalName: string;
    storageKey: string;
    mimeType: string;
    sizeBytes: number;
    checksum: string;
  }) {
    return prisma.files.create({
      data: {
        id: data.id,
        project_id: data.projectId,
        uploaded_by: data.uploadedBy,
        kind: data.kind,
        original_name: data.originalName,
        storage_key: data.storageKey,
        mime_type: data.mimeType,
        size_bytes: BigInt(data.sizeBytes),
        checksum_sha256: data.checksum,
        upload_status: 'complete',
        scan_status: 'pending',
      },
      select: { id: true, original_name: true },
    });
  },
};
