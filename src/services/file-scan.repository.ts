import { prisma } from '../lib/prisma.js';

export const fileScanRepository = {
  findFile(fileId: string) {
    return prisma.files.findUnique({
      where: { id: fileId },
      select: {
        id: true,
        storage_key: true,
        upload_status: true,
        scan_status: true,
        deleted_at: true,
        quality_flags: true,
      },
    });
  },

  /**
   * Sets scan_status and quality_flags.scan in one statement. The JSON is merged in the
   * database (quality_flags || {"scan": ...}), so the analyse-media job, which may write the
   * other flags at the same moment, never loses this key and this never loses its keys.
   * `onlyFrom`: change only while the status is one of these (null: always).
   */
  async record(
    fileId: string,
    status: 'pending' | 'clean' | 'infected' | 'failed',
    /** quality_flags.scan (services/file-scan.service.ts ScanFlag), stored as JSON. */
    scan: object,
    onlyFrom: readonly string[] | null = null,
  ): Promise<boolean> {
    const flag = JSON.stringify({ scan });
    const changed = onlyFrom
      ? await prisma.$executeRaw`
          UPDATE files
             SET scan_status = ${status},
                 quality_flags = COALESCE(quality_flags, '{}'::jsonb) || ${flag}::jsonb,
                 updated_at = now()
           WHERE id = ${fileId}::uuid AND scan_status = ANY(${[...onlyFrom]}::text[])`
      : await prisma.$executeRaw`
          UPDATE files
             SET scan_status = ${status},
                 quality_flags = COALESCE(quality_flags, '{}'::jsonb) || ${flag}::jsonb,
                 updated_at = now()
           WHERE id = ${fileId}::uuid`;
    return changed > 0;
  },
};
