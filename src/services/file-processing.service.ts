import { createHash } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { enqueue, QUEUES } from '../jobs/queues.js';
import { logger } from '../lib/logger.js';
import { mediaProbe, type MediaInfo } from '../lib/media-probe.js';
import { storage } from '../lib/storage.js';
import { fileProcessingRepository } from './file-processing.repository.js';

/**
 * Work that runs after a file is stored, in the analyse-media background job:
 *  - checksum: SHA-256 streamed from storage; replaces the placeholder "pending", or is
 *    compared with the one the browser sent (a mismatch is recorded in
 *    quality_flags.checksum_mismatch and logged; the file is not failed);
 *  - media details with ffprobe when it is installed: duration_seconds, sample_rate_hz,
 *    channels and basic quality_flags.media. Without ffprobe they are skipped (one warning).
 *
 * TODO: virus scan (e.g. ClamAV) setting files.scan_status to clean / infected / failed.
 * Until a scanner exists scan_status stays "pending": files are never marked clean without
 * being scanned (downloads are allowed; only "infected" is blocked).
 * TODO (linguist-editor step): compressed preview and waveform for GET /files/{id}/stream.
 */
export function queueFileProcessing(fileId: string): void {
  enqueue(QUEUES.analyseMedia, { fileId }).catch((err: unknown) => {
    logger.error(
      { event: 'file.processing_queue_error', file_id: fileId, error: (err as Error).message },
      'Could not queue file processing',
    );
  });
}

const MEDIA_TYPE = /^(audio|video)\//;

async function sha256Of(key: string): Promise<string | null> {
  const stream = await storage().getObjectStream(key);
  if (!stream) return null;
  const hash = createHash('sha256');
  for await (const chunk of stream) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

/** Basic quality flags from ffprobe's answer (no audio, mono, low sample rate, very short). */
function mediaFlags(info: MediaInfo): Record<string, boolean | number> {
  return {
    has_audio: info.hasAudio,
    has_video: info.hasVideo,
    ...(info.hasAudio && {
      mono: info.channels === 1,
      low_sample_rate: info.sampleRateHz !== null && info.sampleRateHz < 16_000,
    }),
    very_short: info.durationSeconds !== null && info.durationSeconds < 2,
  };
}

export type AnalyseOutcome = 'analysed' | 'skipped';

/** The analyse-media job. Safe to run twice. */
export async function analyseFile(fileId: string): Promise<AnalyseOutcome> {
  const file = await fileProcessingRepository.findFile(fileId);
  if (!file || file.upload_status !== 'complete') return 'skipped';
  const log = { event: 'file.analysis', file_id: file.id };

  const checksum = await sha256Of(file.storage_key);
  if (!checksum) {
    logger.warn(log, 'Stored object not found; file not analysed');
    return 'skipped';
  }
  const flags: Record<string, Prisma.InputJsonValue> =
    file.quality_flags &&
    typeof file.quality_flags === 'object' &&
    !Array.isArray(file.quality_flags)
      ? { ...(file.quality_flags as Record<string, Prisma.InputJsonValue>) }
      : {};
  const sent = file.checksum_sha256.toLowerCase();
  if (sent !== 'pending' && sent !== checksum) {
    flags.checksum_mismatch = { sent: file.checksum_sha256, computed: checksum };
    logger.warn(log, 'Checksum sent by the browser does not match the stored file');
  }

  let media: MediaInfo | null = null;
  if (MEDIA_TYPE.test(file.mime_type)) {
    try {
      const source =
        (await storage().localPath(file.storage_key)) ??
        (await storage().signDownloadUrl(file.storage_key, { expiresIn: 900 }));
      media = await mediaProbe().probe(source);
    } catch (err) {
      // Unreadable media is recorded, not fatal.
      flags.media_error = true;
      logger.warn({ ...log, error: (err as Error).message.slice(0, 200) }, 'ffprobe failed');
    }
  }
  if (media) flags.media = mediaFlags(media);

  await fileProcessingRepository.updateAnalysis(file.id, {
    checksum: sent === 'pending' ? checksum : file.checksum_sha256,
    ...(media && {
      durationSeconds: media.durationSeconds,
      sampleRateHz: media.sampleRateHz,
      channels: media.channels,
    }),
    qualityFlags: flags,
  });
  logger.info({ ...log, probed: Boolean(media) }, 'File analysed');
  return 'analysed';
}
