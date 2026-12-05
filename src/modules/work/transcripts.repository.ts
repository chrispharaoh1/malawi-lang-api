import type { Prisma } from '@prisma/client';
import { TRANSCRIPT_TASK_TYPES } from '../../config/transcripts.js';
import { prisma } from '../../lib/prisma.js';

type Tx = Prisma.TransactionClient;
type Db = Tx | typeof prisma;

export const transcriptSelect = {
  id: true,
  service_request_id: true,
  file_id: true,
  style: true,
  version: true,
  status: true,
  origin: true,
  word_count: true,
  average_confidence: true,
  created_at: true,
  updated_at: true,
  languages: { select: { code: true, name: true } },
  files: { select: { id: true, original_name: true, duration_seconds: true, storage_key: true } },
  service_requests: {
    select: {
      id: true,
      reference: true,
      projects: { select: { id: true, reference: true, title: true } },
    },
  },
} satisfies Prisma.transcriptsSelect;
export type TranscriptRow = Prisma.transcriptsGetPayload<{ select: typeof transcriptSelect }>;

export const speakerSelect = {
  id: true,
  label: true,
  name: true,
  gender: true,
  age_range: true,
  created_at: true,
  updated_at: true,
} satisfies Prisma.transcript_speakersSelect;
export type SpeakerRow = Prisma.transcript_speakersGetPayload<{ select: typeof speakerSelect }>;

export const segmentSelect = {
  id: true,
  seq: true,
  start_ms: true,
  end_ms: true,
  text: true,
  speaker_id: true,
  confidence: true,
  is_unclear: true,
  edited_by: true,
  updated_at: true,
} satisfies Prisma.transcript_segmentsSelect;
export type SegmentRow = Prisma.transcript_segmentsGetPayload<{ select: typeof segmentSelect }>;

/** A segment as saved by the bulk save (final seq already set). */
export interface SegmentWrite {
  id: string;
  seq: number;
  start_ms: number;
  end_ms: number;
  text: string;
  speaker_id: string | null;
  is_unclear: boolean;
  /** Text, times, speaker or flag changed: edited_by is set to the linguist. */
  changed: boolean;
}

export const transcriptsRepository = {
  transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    return prisma.$transaction(fn, { timeout: 30_000 });
  },

  /** The current (not superseded) transcript of a request's file: the highest version. */
  findCurrent(requestId: string, fileId: string, db: Db = prisma) {
    return db.transcripts.findFirst({
      where: { service_request_id: requestId, file_id: fileId, status: { not: 'superseded' } },
      orderBy: { version: 'desc' },
      select: transcriptSelect,
    });
  },

  /** Creates version 1 unless it exists (two first opens at once: one wins, no error). */
  async createDraftIfMissing(data: {
    requestId: string;
    fileId: string;
    languageId: string;
    style: 'clean' | 'verbatim';
    createdBy: string;
  }): Promise<void> {
    const now = new Date();
    await prisma.transcripts.createMany({
      data: [
        {
          service_request_id: data.requestId,
          file_id: data.fileId,
          language_id: data.languageId,
          style: data.style,
          version: 1,
          status: 'draft',
          origin: 'human',
          created_by: data.createdBy,
          created_at: now,
          // Milliseconds only, so it can be sent back as base_version unchanged.
          updated_at: now,
        },
      ],
      skipDuplicates: true,
    });
  },

  /**
   * A transcript the linguist may see: its request has a transcript task (transcribe or
   * proofread) assigned to them that is not cancelled. Returns those tasks' statuses too.
   */
  findVisible(transcriptId: string, userId: string, db: Db = prisma) {
    return db.transcripts.findFirst({
      where: {
        id: transcriptId,
        service_requests: {
          projects: { deleted_at: null },
          tasks: {
            some: {
              assignee_id: userId,
              task_type: { in: [...TRANSCRIPT_TASK_TYPES] },
              status: { not: 'cancelled' },
            },
          },
        },
      },
      select: {
        ...transcriptSelect,
        service_requests: {
          select: {
            ...transcriptSelect.service_requests.select,
            tasks: {
              where: {
                assignee_id: userId,
                task_type: { in: [...TRANSCRIPT_TASK_TYPES] },
                status: { not: 'cancelled' },
              },
              select: { id: true, status: true },
            },
          },
        },
      },
    });
  },

  /** Locks the transcript row; its updated_at to the millisecond (Postgres keeps microseconds). */
  async lock(tx: Tx, transcriptId: string): Promise<Date | null> {
    const rows = await tx.$queryRaw<{ updated_ms: Date }[]>`
      SELECT date_trunc('milliseconds', updated_at) AS updated_ms
      FROM transcripts WHERE id = ${transcriptId}::uuid FOR UPDATE`;
    return rows[0]?.updated_ms ?? null;
  },

  find(transcriptId: string, db: Db = prisma) {
    return db.transcripts.findUniqueOrThrow({
      where: { id: transcriptId },
      select: transcriptSelect,
    });
  },

  speakers(transcriptId: string, db: Db = prisma) {
    return db.transcript_speakers.findMany({
      where: { transcript_id: transcriptId },
      orderBy: [{ created_at: 'asc' }, { id: 'asc' }],
      select: speakerSelect,
    });
  },

  segments(transcriptId: string, db: Db = prisma) {
    return db.transcript_segments.findMany({
      where: { transcript_id: transcriptId },
      orderBy: { seq: 'asc' },
      select: segmentSelect,
    });
  },

  findSegment(tx: Tx, transcriptId: string, segmentId: string) {
    return tx.transcript_segments.findFirst({
      where: { id: segmentId, transcript_id: transcriptId },
      select: segmentSelect,
    });
  },

  /** The segments at these positions (neighbours, for overlap checks). */
  atSeqs(tx: Tx, transcriptId: string, seqs: number[]) {
    return tx.transcript_segments.findMany({
      where: { transcript_id: transcriptId, seq: { in: seqs } },
      orderBy: { seq: 'asc' },
      select: segmentSelect,
    });
  },

  async segmentCount(tx: Tx, transcriptId: string): Promise<number> {
    return tx.transcript_segments.count({ where: { transcript_id: transcriptId } });
  },

  /** Bulk save, step 1: frees every seq (made negative) so rows can be renumbered. */
  async releaseSeqs(tx: Tx, transcriptId: string): Promise<void> {
    await tx.$executeRaw`
      UPDATE transcript_segments SET seq = -seq WHERE transcript_id = ${transcriptId}::uuid AND seq > 0`;
  },

  async deleteSegmentsExcept(tx: Tx, transcriptId: string, keepIds: string[]): Promise<number> {
    const result = await tx.transcript_segments.deleteMany({
      where: { transcript_id: transcriptId, id: { notIn: keepIds } },
    });
    return result.count;
  },

  /**
   * Updates many segments in one statement. uuid arrays go through text[]: Prisma sends an
   * all-null array as integer[], which Postgres cannot cast to uuid[].
   */
  async updateSegments(
    tx: Tx,
    transcriptId: string,
    rows: readonly SegmentWrite[],
    userId: string,
    now: Date,
  ): Promise<void> {
    if (!rows.length) return;
    await tx.$executeRaw`
      UPDATE transcript_segments AS s SET
        seq = v.seq,
        start_ms = v.start_ms,
        end_ms = v.end_ms,
        text = v.text,
        speaker_id = v.speaker_id,
        is_unclear = v.is_unclear,
        edited_by = CASE WHEN v.changed THEN ${userId}::uuid ELSE s.edited_by END,
        updated_at = CASE WHEN v.changed THEN ${now} ELSE s.updated_at END
      FROM unnest(
        ${rows.map((r) => r.id)}::text[]::uuid[],
        ${rows.map((r) => r.seq)}::int[],
        ${rows.map((r) => r.start_ms)}::bigint[],
        ${rows.map((r) => r.end_ms)}::bigint[],
        ${rows.map((r) => r.text)}::text[],
        ${rows.map((r) => r.speaker_id)}::text[]::uuid[],
        ${rows.map((r) => r.is_unclear)}::boolean[],
        ${rows.map((r) => r.changed)}::boolean[]
      ) AS v(id, seq, start_ms, end_ms, text, speaker_id, is_unclear, changed)
      WHERE s.id = v.id AND s.transcript_id = ${transcriptId}::uuid`;
  },

  async insertSegments(
    tx: Tx,
    transcriptId: string,
    rows: readonly Omit<SegmentWrite, 'changed'>[],
    userId: string,
    now: Date,
  ): Promise<void> {
    if (!rows.length) return;
    await tx.transcript_segments.createMany({
      data: rows.map((r) => ({
        id: r.id,
        transcript_id: transcriptId,
        seq: r.seq,
        start_ms: r.start_ms,
        end_ms: r.end_ms,
        text: r.text,
        speaker_id: r.speaker_id,
        is_unclear: r.is_unclear,
        edited_by: userId,
        created_at: now,
        updated_at: now,
      })),
    });
  },

  /** Makes room at `position`: every seq >= position moves up by one (two steps: unique seq). */
  async openGap(tx: Tx, transcriptId: string, position: number): Promise<void> {
    await tx.$executeRaw`
      UPDATE transcript_segments SET seq = -(seq + 1)
      WHERE transcript_id = ${transcriptId}::uuid AND seq >= ${position}`;
    await tx.$executeRaw`
      UPDATE transcript_segments SET seq = -seq
      WHERE transcript_id = ${transcriptId}::uuid AND seq < 0`;
  },

  /** Closes the gap after a delete: every seq above `position` moves down by one. */
  async closeGap(tx: Tx, transcriptId: string, position: number): Promise<void> {
    await tx.$executeRaw`
      UPDATE transcript_segments SET seq = -(seq - 1)
      WHERE transcript_id = ${transcriptId}::uuid AND seq > ${position}`;
    await tx.$executeRaw`
      UPDATE transcript_segments SET seq = -seq
      WHERE transcript_id = ${transcriptId}::uuid AND seq < 0`;
  },

  updateSegment(tx: Tx, segmentId: string, data: Prisma.transcript_segmentsUncheckedUpdateInput) {
    return tx.transcript_segments.update({ where: { id: segmentId }, data, select: segmentSelect });
  },

  async deleteSegment(tx: Tx, segmentId: string): Promise<void> {
    await tx.transcript_segments.delete({ where: { id: segmentId } });
  },

  /** Word count and average confidence from the segments; updated_at set to `now`. */
  async recomputeStats(tx: Tx, transcriptId: string, now: Date): Promise<void> {
    await tx.$executeRaw`
      UPDATE transcripts AS t SET
        word_count = stats.words,
        average_confidence = stats.confidence,
        updated_at = ${now}
      FROM (
        SELECT
          COALESCE(SUM(cardinality(regexp_split_to_array(btrim(text, E' \\t\\r\\n'), E'\\\\s+')))
            FILTER (WHERE btrim(text, E' \\t\\r\\n') <> ''), 0)::int AS words,
          AVG(confidence) AS confidence
        FROM transcript_segments WHERE transcript_id = ${transcriptId}::uuid
      ) AS stats
      WHERE t.id = ${transcriptId}::uuid`;
  },

  speakerIds(tx: Tx, transcriptId: string) {
    return tx.transcript_speakers.findMany({
      where: { transcript_id: transcriptId },
      select: { id: true, label: true },
    });
  },

  findSpeaker(transcriptId: string, speakerId: string, db: Db = prisma) {
    return db.transcript_speakers.findFirst({
      where: { id: speakerId, transcript_id: transcriptId },
      select: speakerSelect,
    });
  },

  createSpeaker(tx: Tx, data: Prisma.transcript_speakersUncheckedCreateInput) {
    return tx.transcript_speakers.create({ data, select: speakerSelect });
  },

  updateSpeaker(tx: Tx, speakerId: string, data: Prisma.transcript_speakersUncheckedUpdateInput) {
    return tx.transcript_speakers.update({
      where: { id: speakerId },
      data: { ...data, updated_at: new Date() },
      select: speakerSelect,
    });
  },
};
