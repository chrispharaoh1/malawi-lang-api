import type { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma.js';

export const fileProcessingRepository = {
  findFile(fileId: string) {
    return prisma.files.findFirst({
      where: { id: fileId, deleted_at: null },
      select: {
        id: true,
        storage_key: true,
        mime_type: true,
        upload_status: true,
        checksum_sha256: true,
        quality_flags: true,
      },
    });
  },

  /**
   * Merges keys into quality_flags in the database (quality_flags || flags): keys written by
   * other jobs at the same time (the virus scan's "scan") are kept.
   */
  mergeQualityFlags(
    fileId: string,
    flags: Prisma.InputJsonObject,
    db: Prisma.TransactionClient | typeof prisma = prisma,
  ) {
    return db.$executeRaw`
      UPDATE files
         SET quality_flags = COALESCE(quality_flags, '{}'::jsonb) || ${JSON.stringify(flags)}::jsonb,
             updated_at = now()
       WHERE id = ${fileId}::uuid`;
  },

  updateAnalysis(
    fileId: string,
    data: {
      checksum: string;
      durationSeconds?: number | null;
      sampleRateHz?: number | null;
      channels?: number | null;
      qualityFlags: Prisma.InputJsonObject;
    },
  ) {
    return prisma.$transaction(async (tx) => {
      await tx.files.update({
        where: { id: fileId },
        data: {
          checksum_sha256: data.checksum,
          ...(data.durationSeconds !== undefined && {
            duration_seconds:
              data.durationSeconds === null ? null : data.durationSeconds.toFixed(2),
          }),
          ...(data.sampleRateHz !== undefined && { sample_rate_hz: data.sampleRateHz }),
          ...(data.channels !== undefined && { channels: data.channels }),
          updated_at: new Date(),
        },
        select: { id: true },
      });
      await fileProcessingRepository.mergeQualityFlags(fileId, data.qualityFlags, tx);
    });
  },

  /** Merges flags into quality_flags (the waveform re-run). */
  updateQualityFlags(fileId: string, qualityFlags: Prisma.InputJsonObject) {
    return fileProcessingRepository.mergeQualityFlags(fileId, qualityFlags);
  },
};
