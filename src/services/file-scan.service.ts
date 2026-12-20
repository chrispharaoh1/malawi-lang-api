import { env } from '../config/env.js';
import { enqueue, QUEUES } from '../jobs/queues.js';
import { logger } from '../lib/logger.js';
import { storage } from '../lib/storage.js';
import { ScanError, virusScanner } from '../lib/virus-scanner.js';
import { fileScanRepository as repo } from './file-scan.repository.js';
import { settingsService } from './settings.service.js';

/*
 * Virus scan of an uploaded file (scan-file job, Prompt B7).
 *
 * Queued right after an upload completes, on its own queue (src/jobs/queues.ts) so it never
 * waits behind analyse-media (ffmpeg) or the timed jobs. Every scan ends in a final status:
 *   clean     no virus found, or scanning is off (files.scan_mode "off", development only:
 *             scan_skipped true);
 *   infected  the scanner found a virus (signature recorded); never served to anyone;
 *   failed    the file could not be scanned; scan_error says why: scanner_not_configured,
 *             scan_mode_off_not_allowed (production), timeout, scanner_unreachable,
 *             scanner_error, file_missing. Transient errors are retried first.
 * files.scan_status keeps the values the table allows (pending, clean, infected, failed); the
 * details live in files.quality_flags.scan:
 *   { status, engine, scanned_at, error, skipped, signature?, requested_at?, requested_by? }
 */

export type ScanOutcome = 'clean' | 'infected' | 'failed' | 'skipped';

/** What a failed scan's scan_error can be. */
export type ScanFailure =
  | 'scanner_not_configured'
  | 'scan_mode_off_not_allowed'
  | 'timeout'
  | 'scanner_unreachable'
  | 'scanner_error'
  | 'file_missing';

/** quality_flags.scan as written by this service. */
export interface ScanFlag {
  status: 'pending' | 'clean' | 'infected' | 'failed';
  engine: string | null;
  scanned_at: string | null;
  error: ScanFailure | null;
  skipped: boolean;
  signature?: string | null;
  requested_at?: string;
  requested_by?: string;
}

/** quality_flags.scan of a file, or null (files from before Prompt B7). */
export function scanFlagOf(flags: unknown): Partial<ScanFlag> | null {
  if (!flags || typeof flags !== 'object' || Array.isArray(flags)) return null;
  const scan = (flags as Record<string, unknown>).scan;
  return scan && typeof scan === 'object' && !Array.isArray(scan) ? scan : null;
}

const save = (fileId: string, status: ScanFlag['status'], flag: ScanFlag) =>
  repo.record(fileId, status, flag);

/** Queues the scan of one file (after an upload, or a rescan). Never throws. */
export function queueFileScan(fileId: string): void {
  enqueue(QUEUES.scanFile, { fileId }).catch((err: unknown) => {
    logger.error(
      { event: 'file.scan_queue_error', file_id: fileId, error: (err as Error).message },
      'Could not queue the virus scan',
    );
  });
}

async function fail(fileId: string, engine: string | null, error: ScanFailure) {
  await save(fileId, 'failed', {
    status: 'failed',
    engine,
    scanned_at: new Date().toISOString(),
    error,
    skipped: false,
  });
  logger.warn({ event: 'file.scan_failed', file_id: fileId, reason: error }, 'Virus scan failed');
  return 'failed' as const;
}

/**
 * The scan-file job. `final` is true on the last attempt: a transient scanner error then
 * records "failed" instead of throwing (which makes pg-boss retry). Safe to run twice: a file
 * that is already clean or infected is skipped (a rescan sets it back to pending first).
 */
export async function scanFile(fileId: string, attempt: { final: boolean }): Promise<ScanOutcome> {
  const file = await repo.findFile(fileId);
  if (!file || file.deleted_at || file.upload_status !== 'complete') return 'skipped';
  if (file.scan_status === 'clean' || file.scan_status === 'infected') return 'skipped';

  const mode = await settingsService.scanMode(env.NODE_ENV);
  if (mode === 'off') {
    await save(file.id, 'clean', {
      status: 'clean',
      engine: null,
      scanned_at: new Date().toISOString(),
      error: null,
      skipped: true,
    });
    return 'clean';
  }
  if (mode === 'off_refused') return fail(file.id, null, 'scan_mode_off_not_allowed');

  const scanner = virusScanner();
  if (!scanner) return fail(file.id, null, 'scanner_not_configured');
  const source = await storage().getObjectStream(file.storage_key);
  if (!source) return fail(file.id, scanner.engine, 'file_missing');

  try {
    const verdict = await scanner.scan(source, { timeoutMs: env.SCAN_TIMEOUT_SECONDS * 1000 });
    const scannedAt = new Date().toISOString();
    if (verdict.infected) {
      await save(file.id, 'infected', {
        status: 'infected',
        engine: scanner.engine,
        scanned_at: scannedAt,
        error: null,
        skipped: false,
        signature: verdict.signature,
      });
      logger.warn(
        { event: 'file.infected', file_id: file.id, signature: verdict.signature },
        'Virus found in an uploaded file',
      );
      return 'infected';
    }
    await save(file.id, 'clean', {
      status: 'clean',
      engine: scanner.engine,
      scanned_at: scannedAt,
      error: null,
      skipped: false,
    });
    return 'clean';
  } catch (err) {
    const reason: ScanFailure = err instanceof ScanError ? err.reason : 'scanner_error';
    if (!attempt.final) {
      logger.info(
        { event: 'file.scan_retry', file_id: file.id, reason },
        'Virus scan will be retried',
      );
      throw err;
    }
    return fail(file.id, scanner.engine, reason);
  }
}

/**
 * Sets a file back to pending and queues a new scan (POST /admin/files/{id}/rescan). Returns
 * the scan flag written.
 */
export async function requestRescan(fileId: string, userId: string): Promise<ScanFlag> {
  const flag: ScanFlag = {
    status: 'pending',
    engine: null,
    scanned_at: null,
    error: null,
    skipped: false,
    requested_at: new Date().toISOString(),
    requested_by: userId,
  };
  await save(fileId, 'pending', flag);
  queueFileScan(fileId);
  return flag;
}
