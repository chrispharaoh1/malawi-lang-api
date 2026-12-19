import type { Prisma } from '@prisma/client';
import { prisma } from '../lib/prisma.js';

type Tx = Prisma.TransactionClient;
type Db = Tx | typeof prisma;

/*
 * Queries for quality review: submission rounds (status_history), review decisions
 * (quality_reviews) and the submitted work (transcripts, subtitle tracks). No permission
 * checks here: callers load the task within the user's scope first.
 */

const reviewSelect = {
  id: true,
  task_id: true,
  decision: true,
  comments: true,
  round: true,
  line_comments: true,
  reviewed_at: true,
  users: { select: { id: true, full_name: true } },
} satisfies Prisma.quality_reviewsSelect;
export type ReviewRow = Prisma.quality_reviewsGetPayload<{ select: typeof reviewSelect }>;

const segmentSelect = {
  id: true,
  seq: true,
  start_ms: true,
  end_ms: true,
  text: true,
  is_unclear: true,
  updated_at: true,
  speaker_id: true,
} satisfies Prisma.transcript_segmentsSelect;

const cueSelect = {
  id: true,
  seq: true,
  start_ms: true,
  end_ms: true,
  text: true,
  char_count: true,
  reading_speed_cps: true,
  updated_at: true,
} satisfies Prisma.subtitle_cuesSelect;

const language = { select: { code: true, name: true } } as const;

export const taskReviewRepository = {
  /** Submissions per task (status_history rows to "submitted"): the current round. */
  async submissionCounts(taskIds: readonly string[], db: Db = prisma) {
    const counts = new Map<string, number>();
    if (!taskIds.length) return counts;
    const rows = await db.status_history.groupBy({
      by: ['entity_id'],
      where: { entity_type: 'task', to_status: 'submitted', entity_id: { in: [...taskIds] } },
      _count: { _all: true },
    });
    for (const row of rows) counts.set(row.entity_id, row._count._all);
    return counts;
  },

  /** When each round was submitted, oldest first (index 0 = round 1). */
  async submissionTimes(taskId: string): Promise<Date[]> {
    const rows = await prisma.status_history.findMany({
      where: { entity_type: 'task', entity_id: taskId, to_status: 'submitted' },
      orderBy: [{ changed_at: 'asc' }, { id: 'asc' }],
      select: { changed_at: true },
    });
    return rows.map((r) => r.changed_at);
  },

  /** The newest decision of each task. */
  async latestReviews(taskIds: readonly string[]): Promise<Map<string, ReviewRow>> {
    const latest = new Map<string, ReviewRow>();
    if (!taskIds.length) return latest;
    const rows = await prisma.quality_reviews.findMany({
      where: { task_id: { in: [...new Set(taskIds)] } },
      orderBy: [{ reviewed_at: 'desc' }, { created_at: 'desc' }],
      select: reviewSelect,
    });
    for (const row of rows) if (!latest.has(row.task_id)) latest.set(row.task_id, row);
    return latest;
  },

  /** Every decision on a task, oldest first. */
  reviews(taskId: string) {
    return prisma.quality_reviews.findMany({
      where: { task_id: taskId },
      orderBy: [{ reviewed_at: 'asc' }, { created_at: 'asc' }],
      select: reviewSelect,
    });
  },

  createReview(
    tx: Tx,
    data: {
      taskId: string;
      reviewerId: string;
      decision: string;
      comments: string;
      round: number;
      lineComments: Prisma.InputJsonValue;
    },
  ) {
    const now = new Date();
    return tx.quality_reviews.create({
      data: {
        task_id: data.taskId,
        reviewer_id: data.reviewerId,
        decision: data.decision,
        comments: data.comments,
        round: data.round,
        line_comments: data.lineComments,
        reviewed_at: now,
        created_at: now,
        updated_at: now,
      },
      select: { id: true },
    });
  },

  /** The current (not superseded) transcript of a request's file, with its segments. */
  async transcript(requestId: string, fileId: string) {
    const transcript = await prisma.transcripts.findFirst({
      where: { service_request_id: requestId, file_id: fileId, status: { not: 'superseded' } },
      orderBy: { version: 'desc' },
      select: {
        id: true,
        version: true,
        status: true,
        style: true,
        language_id: true,
        updated_at: true,
        languages: language,
        transcript_speakers: {
          orderBy: { created_at: 'asc' },
          select: { id: true, label: true, name: true },
        },
      },
    });
    if (!transcript) return null;
    const segments = await prisma.transcript_segments.findMany({
      where: { transcript_id: transcript.id },
      orderBy: { seq: 'asc' },
      select: segmentSelect,
    });
    return { ...transcript, segments };
  },

  /** The current subtitle track of a request, with its cues. */
  async track(requestId: string) {
    const track = await prisma.subtitle_tracks.findFirst({
      where: {
        service_request_id: requestId,
        track_type: 'subtitles',
        status: { not: 'superseded' },
      },
      orderBy: { version: 'desc' },
      select: {
        id: true,
        version: true,
        status: true,
        format: true,
        language_id: true,
        style_config: true,
        updated_at: true,
        languages: language,
      },
    });
    if (!track) return null;
    const cues = await prisma.subtitle_cues.findMany({
      where: { track_id: track.id },
      orderBy: { seq: 'asc' },
      select: cueSelect,
    });
    return { ...track, cues };
  },

  /** Transcript segment ids and subtitle cue ids of a request (comment targets). */
  async targetIds(requestId: string, kind: 'segment' | 'cue', ids: readonly string[]) {
    if (!ids.length) return new Set<string>();
    const rows =
      kind === 'segment'
        ? await prisma.transcript_segments.findMany({
            where: {
              id: { in: [...ids] },
              transcripts: { service_request_id: requestId, status: { not: 'superseded' } },
            },
            select: { id: true },
          })
        : await prisma.subtitle_cues.findMany({
            where: {
              id: { in: [...ids] },
              subtitle_tracks: { service_request_id: requestId, status: { not: 'superseded' } },
            },
            select: { id: true },
          });
    return new Set(rows.map((r) => r.id));
  },
};
