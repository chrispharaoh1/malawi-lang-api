import { logger } from '../lib/logger.js';

/**
 * Work that runs after a file is stored. Stub for now: it only logs.
 *
 * TODO (background jobs, BullMQ, in a later step):
 *  - virus scan (ClamAV): set files.scan_status to clean / infected / failed. Until a scanner
 *    exists scan_status stays "pending" (downloads are allowed; only "infected" is blocked).
 *  - duration and format analysis with FFmpeg/ffprobe: files.duration_seconds,
 *    sample_rate_hz, channels, quality_flags (e.g. low volume, background noise).
 *  - compressed preview and waveform for low-data playback (GET /files/{id}/stream).
 *  - checksum: compute SHA-256 when checksum_sha256 is "pending" (multipart uploads where the
 *    browser did not send one), and compare it when one was sent.
 */
export function queueFileProcessing(fileId: string): void {
  logger.info(
    { event: 'file.processing_queued', file_id: fileId },
    'File processing queued (stub)',
  );
}
