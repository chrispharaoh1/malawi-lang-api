import { createHash } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { enqueue, QUEUES } from '../jobs/queues.js';
import { logger } from '../lib/logger.js';
import { mediaProbe, type MediaInfo } from '../lib/media-probe.js';
import { waveformGenerator, waveformKey } from '../lib/media-waveform.js';
import { storage } from '../lib/storage.js';
import { fileProcessingRepository } from './file-processing.repository.js';
import { queueFileScan } from './file-scan.service.js';

/**
 * Work that runs after a file is stored, in the analyse-media background job:
 *  - checksum: SHA-256 streamed from storage; replaces the placeholder "pending", or is
 *    compared with the one the browser sent (a mismatch is recorded in
 *    quality_flags.checksum_mismatch and logged; the file is not failed);
 *  - media details with ffprobe when it is installed: duration_seconds, sample_rate_hz,
 *    channels and basic quality_flags.media. Without ffprobe they are skipped (one warning);
 *  - waveform peaks of audio and video with ffmpeg (src/lib/media-waveform.ts), stored at
 *    waveforms/{file_id}/peaks-v2.json; quality_flags.waveform records the outcome
 *    ({ status: "ready", length, duration_ms, samples_per_second, generated_at } or
 *    { status: "unavailable", reason: "ffmpeg_missing" | "no_audio" | "decode_failed" }).
 *
 * The virus scan runs in its own job (scan-file, src/services/file-scan.service.ts), queued
 * here first so it never waits for this one. analyse-media merges its flags into
 * quality_flags (it never removes the scan's "scan" key).
 * TODO: compressed preview for GET /files/{id}/stream.
 */
export function queueFileProcessing(fileId: string): void {
  queueFileScan(fileId);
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

/** A local path (local driver) or a short-lived signed URL ffmpeg and ffprobe can read. */
async function mediaSource(storageKey: string): Promise<string> {
  return (
    (await storage().localPath(storageKey)) ??
    (await storage().signDownloadUrl(storageKey, { expiresIn: 900 }))
  );
}

export type WaveformFlag = Record<string, Prisma.InputJsonValue>;

/**
 * Makes and stores the waveform peaks of a media file; the value for quality_flags.waveform.
 * Never throws: a missing ffmpeg or undecodable media gives status "unavailable".
 */
export async function makeWaveform(
  file: { id: string; storage_key: string },
  media: MediaInfo | null,
): Promise<WaveformFlag> {
  const log = { event: 'file.waveform', file_id: file.id };
  if (media && !media.hasAudio) return { status: 'unavailable', reason: 'no_audio' };
  const generator = waveformGenerator();
  if (!(await generator.available())) return { status: 'unavailable', reason: 'ffmpeg_missing' };
  try {
    const peaks = await generator.generate(await mediaSource(file.storage_key));
    await storage().putObject(
      waveformKey(file.id),
      Buffer.from(JSON.stringify(peaks)),
      'application/json',
    );
    logger.info({ ...log, length: peaks.length }, 'Waveform stored');
    return {
      status: 'ready',
      length: peaks.length,
      duration_ms: peaks.duration_ms,
      samples_per_second: peaks.samples_per_second,
      generated_at: new Date().toISOString(),
    };
  } catch (err) {
    // The error can hold the signed source URL: log only its name.
    logger.warn({ ...log, err: (err as Error).name }, 'Waveform failed');
    return { status: 'unavailable', reason: 'decode_failed' };
  }
}

/**
 * quality_flags as an object (a copy), whatever is stored, without the virus scan's "scan"
 * key: that one belongs to the scan-file job, and the flags written here are merged.
 */
function flagsOf(value: unknown): Record<string, Prisma.InputJsonValue> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const { scan: _scan, ...rest } = value as Record<string, Prisma.InputJsonValue>;
  return rest;
}

/**
 * Makes the waveform of one stored media file again (development script and re-runs);
 * "skipped" when the file is missing, not uploaded or not audio or video.
 */
export async function regenerateWaveform(fileId: string): Promise<WaveformFlag | 'skipped'> {
  const file = await fileProcessingRepository.findFile(fileId);
  if (!file || file.upload_status !== 'complete' || !MEDIA_TYPE.test(file.mime_type)) {
    return 'skipped';
  }
  if (!(await storage().headObject(file.storage_key))) return 'skipped';
  const waveform = await makeWaveform(file, null);
  await fileProcessingRepository.updateQualityFlags(file.id, {
    ...flagsOf(file.quality_flags),
    waveform,
  });
  return waveform;
}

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
  const flags = flagsOf(file.quality_flags);
  const sent = file.checksum_sha256.toLowerCase();
  if (sent !== 'pending' && sent !== checksum) {
    flags.checksum_mismatch = { sent: file.checksum_sha256, computed: checksum };
    logger.warn(log, 'Checksum sent by the browser does not match the stored file');
  }

  let media: MediaInfo | null = null;
  if (MEDIA_TYPE.test(file.mime_type)) {
    try {
      media = await mediaProbe().probe(await mediaSource(file.storage_key));
    } catch (err) {
      // Unreadable media is recorded, not fatal.
      flags.media_error = true;
      logger.warn({ ...log, error: (err as Error).message.slice(0, 200) }, 'ffprobe failed');
    }
  }
  if (media) flags.media = mediaFlags(media);
  if (MEDIA_TYPE.test(file.mime_type)) flags.waveform = await makeWaveform(file, media);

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
