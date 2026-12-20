import type { Prisma } from '@prisma/client';
import { SUBTITLE_SERVICES, SUBTITLE_TASK_TYPES } from '../../config/subtitle-rules.js';
import { prisma } from '../../lib/prisma.js';

type Tx = Prisma.TransactionClient;
type Db = Tx | typeof prisma;

export const trackSelect = {
  id: true,
  service_request_id: true,
  language_id: true,
  track_type: true,
  format: true,
  version: true,
  status: true,
  frame_rate: true,
  created_at: true,
  updated_at: true,
  languages: { select: { code: true, name: true } },
  service_requests: {
    select: {
      id: true,
      reference: true,
      projects: { select: { id: true, reference: true, title: true } },
      files: { select: { id: true, duration_seconds: true } },
    },
  },
} satisfies Prisma.subtitle_tracksSelect;
export type TrackRow = Prisma.subtitle_tracksGetPayload<{ select: typeof trackSelect }>;

export const cueSelect = {
  id: true,
  seq: true,
  start_ms: true,
  end_ms: true,
  text: true,
  char_count: true,
  reading_speed_cps: true,
  warnings: true,
  updated_at: true,
} satisfies Prisma.subtitle_cuesSelect;
export type CueRow = Prisma.subtitle_cuesGetPayload<{ select: typeof cueSelect }>;

/** One cue as written (final seq and derived fields already set). */
export interface CueWrite {
  id: string;
  seq: number;
  start_ms: number;
  end_ms: number;
  text: string;
  char_count: number;
  reading_speed_cps: number;
  warnings: string[];
}

/** The linguist's subtitle tasks on a request (subtitling orders only). */
const ownSubtitleTasks = (userId: string): Prisma.tasksWhereInput => ({
  assignee_id: userId,
  task_type: { in: [...SUBTITLE_TASK_TYPES] },
  status: { not: 'cancelled' },
});

export const subtitlesRepository = {
  transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    return prisma.$transaction(fn, { timeout: 30_000 });
  },

  /** The current track of a request (subtitles, not superseded, highest version). */
  findCurrent(requestId: string, db: Db = prisma) {
    return db.subtitle_tracks.findFirst({
      where: {
        service_request_id: requestId,
        track_type: 'subtitles',
        status: { not: 'superseded' },
      },
      orderBy: { version: 'desc' },
      select: trackSelect,
    });
  },

  /** Creates the track version unless it exists (two first opens at once: no error). */
  async createIfMissing(data: { requestId: string; languageId: string; version: number }) {
    const now = new Date();
    await prisma.subtitle_tracks.createMany({
      data: [
        {
          service_request_id: data.requestId,
          language_id: data.languageId,
          track_type: 'subtitles',
          format: 'srt',
          version: data.version,
          status: 'draft',
          created_at: now,
          updated_at: now,
        },
      ],
      skipDuplicates: true,
    });
  },

  /**
   * A final track is never edited: version + 1 is created as a draft with the same cues
   * (in one transaction; if it already exists nothing happens).
   */
  async copyToNextVersion(final: { id: string; version: number; requestId: string }) {
    await prisma.$transaction(async (tx) => {
      const source = await tx.subtitle_tracks.findUniqueOrThrow({ where: { id: final.id } });
      const existing = await tx.subtitle_tracks.findFirst({
        where: {
          service_request_id: final.requestId,
          track_type: 'subtitles',
          language_id: source.language_id,
          version: final.version + 1,
        },
        select: { id: true },
      });
      if (existing) return;
      const now = new Date();
      const next = await tx.subtitle_tracks.create({
        data: {
          service_request_id: final.requestId,
          language_id: source.language_id,
          track_type: source.track_type,
          format: source.format,
          version: final.version + 1,
          status: 'draft',
          frame_rate: source.frame_rate,
          style_config: source.style_config as Prisma.InputJsonValue,
          created_at: now,
          updated_at: now,
        },
        select: { id: true },
      });
      await tx.$executeRaw`
        INSERT INTO subtitle_cues (track_id, seq, start_ms, end_ms, text, char_count, reading_speed_cps, warnings, created_at, updated_at)
        SELECT ${next.id}::uuid, seq, start_ms, end_ms, text, char_count, reading_speed_cps, warnings, ${now}, ${now}
        FROM subtitle_cues WHERE track_id = ${final.id}::uuid`;
    });
  },

  /** A track the linguist may see, with their subtitle tasks' statuses. */
  findVisible(trackId: string, userId: string, db: Db = prisma) {
    return db.subtitle_tracks.findFirst({
      where: {
        id: trackId,
        service_requests: {
          projects: { deleted_at: null },
          services: { code: { in: [...SUBTITLE_SERVICES] } },
          tasks: { some: ownSubtitleTasks(userId) },
        },
      },
      select: {
        ...trackSelect,
        service_requests: {
          select: {
            ...trackSelect.service_requests.select,
            tasks: {
              where: ownSubtitleTasks(userId),
              select: { id: true, status: true, sequence: true },
            },
          },
        },
      },
    });
  },

  /**
   * What the transcript import needs from the track's own request (never another request):
   * its transcribe tasks and its current transcripts (not superseded), newest version first.
   */
  async importSources(requestId: string) {
    const [tasks, transcripts] = await Promise.all([
      prisma.tasks.findMany({
        where: {
          service_request_id: requestId,
          task_type: 'transcribe',
          status: { not: 'cancelled' },
        },
        orderBy: [{ sequence: 'asc' }, { created_at: 'asc' }, { id: 'asc' }],
        select: { id: true, status: true },
      }),
      prisma.transcripts.findMany({
        where: { service_request_id: requestId, status: { not: 'superseded' } },
        orderBy: [{ version: 'desc' }, { created_at: 'desc' }],
        select: {
          id: true,
          version: true,
          status: true,
          language_id: true,
          languages: { select: { code: true, name: true } },
        },
      }),
    ]);
    return { tasks, transcripts };
  },

  /** A transcript's segments in order, with their speakers, and all its speakers. */
  async transcriptForImport(transcriptId: string) {
    const [segments, speakers] = await Promise.all([
      prisma.transcript_segments.findMany({
        where: { transcript_id: transcriptId },
        orderBy: [{ seq: 'asc' }],
        select: {
          id: true,
          start_ms: true,
          end_ms: true,
          text: true,
          transcript_speakers: { select: { label: true, name: true } },
        },
      }),
      prisma.transcript_speakers.findMany({
        where: { transcript_id: transcriptId },
        select: { label: true, name: true },
      }),
    ]);
    return { segments, speakers };
  },

  /** Locks the track row; its updated_at to the millisecond. */
  async lock(tx: Tx, trackId: string): Promise<Date | null> {
    const rows = await tx.$queryRaw<{ updated_ms: Date }[]>`
      SELECT date_trunc('milliseconds', updated_at) AS updated_ms
      FROM subtitle_tracks WHERE id = ${trackId}::uuid FOR UPDATE`;
    return rows[0]?.updated_ms ?? null;
  },

  find(trackId: string, db: Db = prisma) {
    return db.subtitle_tracks.findUniqueOrThrow({ where: { id: trackId }, select: trackSelect });
  },

  cues(trackId: string, db: Db = prisma) {
    return db.subtitle_cues.findMany({
      where: { track_id: trackId },
      orderBy: { seq: 'asc' },
      select: cueSelect,
    });
  },

  findCue(tx: Tx, trackId: string, cueId: string) {
    return tx.subtitle_cues.findFirst({
      where: { id: cueId, track_id: trackId },
      select: cueSelect,
    });
  },

  cueCount(tx: Tx, trackId: string) {
    return tx.subtitle_cues.count({ where: { track_id: trackId } });
  },

  async releaseSeqs(tx: Tx, trackId: string): Promise<void> {
    await tx.$executeRaw`
      UPDATE subtitle_cues SET seq = -seq WHERE track_id = ${trackId}::uuid AND seq > 0`;
  },

  /** Deletes the track's cues not in keepIds; returns the ids deleted. */
  async deleteCuesExcept(tx: Tx, trackId: string, keepIds: string[]): Promise<string[]> {
    const where = { track_id: trackId, id: { notIn: keepIds } };
    const gone = await tx.subtitle_cues.findMany({ where, select: { id: true } });
    if (gone.length) await tx.subtitle_cues.deleteMany({ where });
    return gone.map((g) => g.id);
  },

  /**
   * Writes text, times, seq and derived fields of many cues in one statement (uuid arrays
   * through text[]: see transcripts.repository).
   */
  async updateCues(tx: Tx, trackId: string, rows: readonly CueWrite[], now: Date): Promise<void> {
    if (!rows.length) return;
    await tx.$executeRaw`
      UPDATE subtitle_cues AS c SET
        seq = v.seq,
        start_ms = v.start_ms,
        end_ms = v.end_ms,
        text = v.text,
        char_count = v.char_count,
        reading_speed_cps = v.cps,
        warnings = v.warnings::jsonb,
        updated_at = ${now}
      FROM unnest(
        ${rows.map((r) => r.id)}::text[]::uuid[],
        ${rows.map((r) => r.seq)}::int[],
        ${rows.map((r) => r.start_ms)}::bigint[],
        ${rows.map((r) => r.end_ms)}::bigint[],
        ${rows.map((r) => r.text)}::text[],
        ${rows.map((r) => r.char_count)}::int[]::smallint[],
        ${rows.map((r) => r.reading_speed_cps)}::numeric[],
        ${rows.map((r) => JSON.stringify(r.warnings))}::text[]
      ) AS v(id, seq, start_ms, end_ms, text, char_count, cps, warnings)
      WHERE c.id = v.id AND c.track_id = ${trackId}::uuid`;
  },

  async insertCues(tx: Tx, trackId: string, rows: readonly CueWrite[], now: Date): Promise<void> {
    if (!rows.length) return;
    await tx.subtitle_cues.createMany({
      data: rows.map((r) => ({
        id: r.id,
        track_id: trackId,
        seq: r.seq,
        start_ms: r.start_ms,
        end_ms: r.end_ms,
        text: r.text,
        char_count: r.char_count,
        reading_speed_cps: r.reading_speed_cps,
        warnings: r.warnings,
        created_at: now,
        updated_at: now,
      })),
    });
  },

  async openGap(tx: Tx, trackId: string, position: number): Promise<void> {
    await tx.$executeRaw`
      UPDATE subtitle_cues SET seq = -(seq + 1) WHERE track_id = ${trackId}::uuid AND seq >= ${position}`;
    await tx.$executeRaw`
      UPDATE subtitle_cues SET seq = -seq WHERE track_id = ${trackId}::uuid AND seq < 0`;
  },

  async closeGap(tx: Tx, trackId: string, position: number): Promise<void> {
    await tx.$executeRaw`
      UPDATE subtitle_cues SET seq = -(seq - 1) WHERE track_id = ${trackId}::uuid AND seq > ${position}`;
    await tx.$executeRaw`
      UPDATE subtitle_cues SET seq = -seq WHERE track_id = ${trackId}::uuid AND seq < 0`;
  },

  async deleteCue(tx: Tx, cueId: string): Promise<void> {
    await tx.subtitle_cues.delete({ where: { id: cueId } });
  },

  async touch(tx: Tx, trackId: string, now: Date): Promise<void> {
    await tx.subtitle_tracks.update({ where: { id: trackId }, data: { updated_at: now } });
  },
};
