/**
 * DEVELOPMENT ONLY: npm run dev:make-waveforms -- [fileId ...] [--all]
 *
 * Makes the waveform peaks (GET /files/{id}/waveform) of stored audio and video files with
 * ffmpeg, as the analyse-media job does after an upload: for the file ids given, or for every
 * uploaded media file whose peaks are not ready yet (--all redoes the ready ones too). Files
 * whose object is not in storage (for example the demo seed's placeholder files) are skipped.
 * Needs ffmpeg (FFMPEG_PATH, or ffmpeg on the PATH). Refuses to run when NODE_ENV=production.
 */
import 'dotenv/config';
import { stopQueues } from '../src/jobs/queues.js';
import { prisma } from '../src/lib/prisma.js';
import { waveformGenerator } from '../src/lib/media-waveform.js';
import { regenerateWaveform } from '../src/services/file-processing.service.js';

if (process.env.NODE_ENV === 'production') {
  console.error('Refusing to run: dev:make-waveforms is a development helper, not for production.');
  process.exit(1);
}

const args = process.argv.slice(2);
const ids = args.filter((a) => !a.startsWith('--'));
if (ids.some((id) => !/^[0-9a-f-]{36}$/i.test(id))) {
  console.error('Usage: npm run dev:make-waveforms -- [fileId ...] [--all]');
  process.exit(1);
}

/** The reason it is unavailable, or the number of min/max pairs made. */
const waveformDetail = (flag: Record<string, unknown>) =>
  typeof flag.reason === 'string' ? flag.reason : `${Number(flag.length)} pairs`;

try {
  if (!(await waveformGenerator().available())) {
    console.error('ffmpeg was not found: install it or set FFMPEG_PATH in .env.');
    process.exitCode = 1;
  } else {
    const files = await prisma.files.findMany({
      where: {
        deleted_at: null,
        upload_status: 'complete',
        OR: [{ mime_type: { startsWith: 'audio/' } }, { mime_type: { startsWith: 'video/' } }],
        ...(ids.length && { id: { in: ids } }),
      },
      select: { id: true, original_name: true, quality_flags: true },
      orderBy: { created_at: 'asc' },
    });
    const ready = (flags: unknown) =>
      (flags as { waveform?: { status?: string } } | null)?.waveform?.status === 'ready';
    const todo = files.filter(
      (f) => ids.length || args.includes('--all') || !ready(f.quality_flags),
    );
    const results = [];
    for (const file of todo) {
      const outcome = await regenerateWaveform(file.id);
      results.push({
        file_id: file.id,
        name: file.original_name,
        result: outcome === 'skipped' ? 'skipped (not in storage)' : outcome.status,
        detail: outcome === 'skipped' ? '' : waveformDetail(outcome),
      });
    }
    if (results.length) console.table(results);
    console.log(`${results.length} of ${files.length} media files processed.`);
  }
} catch (err) {
  console.error('dev:make-waveforms failed:', err instanceof Error ? err.message : err);
  process.exitCode = 1;
} finally {
  await stopQueues().catch(() => undefined);
  await prisma.$disconnect();
}
