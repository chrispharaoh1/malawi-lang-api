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
    return prisma.files.update({
      where: { id: fileId },
      data: {
        checksum_sha256: data.checksum,
        ...(data.durationSeconds !== undefined && {
          duration_seconds: data.durationSeconds === null ? null : data.durationSeconds.toFixed(2),
        }),
        ...(data.sampleRateHz !== undefined && { sample_rate_hz: data.sampleRateHz }),
        ...(data.channels !== undefined && { channels: data.channels }),
        quality_flags: data.qualityFlags,
        updated_at: new Date(),
      },
      select: { id: true },
    });
  },

  /** Replaces quality_flags (the waveform re-run keeps the other flags itself). */
  updateQualityFlags(fileId: string, qualityFlags: Prisma.InputJsonObject) {
    return prisma.files.update({
      where: { id: fileId },
      data: { quality_flags: qualityFlags, updated_at: new Date() },
      select: { id: true },
    });
  },
};
