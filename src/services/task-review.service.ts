import type { COMMENT_TARGETS } from '../config/review.js';
import { SUBTITLE_SERVICES, SUBTITLE_TASK_TYPES } from '../config/subtitle-rules.js';
import { usesTranscriptEditor } from '../config/transcripts.js';
import { logger } from '../lib/logger.js';
import { storage } from '../lib/storage.js';
import { taskReviewRepository as repo, type ReviewRow } from './task-review.repository.js';
import { checkTrack } from '../modules/work/subtitle-checks.js';
import { submitChecks } from '../modules/work/transcript-checks.js';
import type { QualityCheckLimits } from './settings.service.js';

/*
 * Quality review of linguist work (Prompt B5), shared by the admin tasks module (staff read
 * of submitted work, review decisions) and the linguist workspace (review block).
 *
 * Rounds: round n is the task's n-th submission (status_history rows to "submitted"); 0 =
 * never submitted. A review decision belongs to the round it was made in.
 *
 * Review records: one quality_reviews row per decision (approved or returned) on a submitted
 * task, with the columns round and line_comments ([{ target_type, target_id, text }], since
 * Prompt B6). `comments` still holds the JSON document { format: "review.v1", round, reason,
 * comments } (the reason lives only there); rows from before the columns are read from it. A
 * row written by anything else (plain text) is read as a reason without line comments.
 *
 * Submission snapshots: transcripts and subtitle tracks are edited in place, so at each submit
 * the work is copied to storage (reviews/tasks/{taskId}/round-{n}.json). The current
 * submission is read live (it cannot change while submitted); earlier rounds come from the
 * snapshots (previous_submission).
 */

export interface ReviewComment {
  target_type: (typeof COMMENT_TARGETS)[number];
  target_id: string;
  text: string;
}

const FORMAT = 'review.v1';

export function encodeReview(input: {
  round: number;
  reason: string | null;
  comments: readonly ReviewComment[];
}): string {
  return JSON.stringify({
    format: FORMAT,
    round: input.round,
    reason: input.reason,
    comments: input.comments,
  });
}

export interface ParsedReview {
  id: string;
  decision: string;
  round: number | null;
  reason: string | null;
  comments: ReviewComment[];
  decided_at: Date;
  reviewer: { id: string; full_name: string } | null;
}

export function parseReview(row: ReviewRow): ParsedReview {
  const base = {
    id: row.id,
    decision: row.decision,
    decided_at: row.reviewed_at,
    reviewer: row.users,
  };
  const columns = Array.isArray(row.line_comments)
    ? (row.line_comments as unknown as ReviewComment[])
    : [];
  try {
    const value = JSON.parse(row.comments ?? '') as Record<string, unknown>;
    if (value && value.format === FORMAT) {
      const fromJson = Array.isArray(value.comments) ? (value.comments as ReviewComment[]) : [];
      return {
        ...base,
        round: row.round ?? (typeof value.round === 'number' ? value.round : null),
        reason: typeof value.reason === 'string' ? value.reason : null,
        comments: columns.length ? columns : fromJson,
      };
    }
  } catch {
    // Plain text below.
  }
  return { ...base, round: row.round ?? null, reason: row.comments ?? null, comments: columns };
}

/* ------------------------------------------------------------------------- */
/* Rounds and the linguist's review block                                    */
/* ------------------------------------------------------------------------- */

export const roundsOf = (taskIds: readonly string[]) => repo.submissionCounts(taskIds);

export type ReviewStatus = 'not_submitted' | 'in_review' | 'changes_requested' | 'approved';

/** What the linguist sees of the review (GET /work/tasks and /work/tasks/{id}). */
export interface LinguistReview {
  round: number;
  status: ReviewStatus;
  last_decision: 'returned' | 'approved' | null;
  /** The round the last decision was made on. */
  decision_round: number | null;
  reason: string | null;
  comments: ReviewComment[];
  decided_at: Date | null;
  /** Never the reviewer's name: always "Reviewer" when there is a decision. */
  decided_by: 'Reviewer' | null;
}

function reviewStatus(
  task: { status: string },
  round: number,
  last: ParsedReview | null,
): ReviewStatus {
  if (task.status === 'approved') return 'approved';
  if (task.status === 'submitted') return 'in_review';
  // Returned and not submitted again since.
  if (last?.decision === 'returned' && round > 0 && (last.round ?? round) === round) {
    return 'changes_requested';
  }
  return 'not_submitted';
}

export async function linguistReviews(
  tasks: readonly { id: string; status: string }[],
): Promise<Map<string, LinguistReview>> {
  const ids = tasks.map((t) => t.id);
  const [rounds, latest] = await Promise.all([repo.submissionCounts(ids), repo.latestReviews(ids)]);
  const out = new Map<string, LinguistReview>();
  for (const task of tasks) {
    const round = rounds.get(task.id) ?? 0;
    const row = latest.get(task.id);
    const last = row ? parseReview(row) : null;
    const decision =
      last?.decision === 'returned' || last?.decision === 'approved' ? last.decision : null;
    out.set(task.id, {
      round,
      status: reviewStatus(task, round, last),
      last_decision: decision,
      decision_round: last ? (last.round ?? null) : null,
      reason: last?.reason ?? null,
      comments: last?.comments ?? [],
      decided_at: last?.decided_at ?? null,
      decided_by: last ? 'Reviewer' : null,
    });
  }
  return out;
}

/* ------------------------------------------------------------------------- */
/* The submitted work                                                        */
/* ------------------------------------------------------------------------- */

export type WorkKind = 'transcript' | 'subtitles';

/**
 * What a task's work is: the transcript (transcribe and proofread tasks that use the
 * transcript editor), the subtitles (subtitle_timing, proofread and translate tasks of
 * subtitling orders), or null (no editor content to review, e.g. voice-over steps).
 */
export function workKind(taskType: string, serviceCode: string): WorkKind | null {
  if (usesTranscriptEditor(taskType, serviceCode)) return 'transcript';
  if (
    SUBTITLE_SERVICES.includes(serviceCode) &&
    (SUBTITLE_TASK_TYPES.includes(taskType) || taskType === 'translate')
  ) {
    return 'subtitles';
  }
  return null;
}

export interface SegmentItem {
  id: string;
  seq: number;
  start_ms: number;
  end_ms: number;
  speaker: { id: string; label: string; name: string | null } | null;
  text: string;
  is_unclear: boolean;
  updated_at: Date | string;
}

export interface CueItem {
  id: string;
  seq: number;
  start_ms: number;
  end_ms: number;
  text: string;
  char_count: number;
  reading_speed_cps: string | null;
  /** The transcript text spoken during the cue, when the cue is a translation of it. */
  source_text: string | null;
  updated_at: Date | string;
}

export interface SubmissionContent {
  kind: WorkKind;
  /** The transcript or track version (versions change only after a delivery). */
  version: number;
  transcript: {
    id: string;
    status: string;
    style: string;
    language: { code: string; name: string };
  } | null;
  track: {
    id: string;
    status: string;
    format: string;
    language: { code: string; name: string };
    style: unknown;
  } | null;
  segments: SegmentItem[] | null;
  cues: CueItem[] | null;
}

/** Transcript text overlapping [start, end), joined with spaces; null when nothing overlaps. */
function overlappingText(
  segments: readonly { start_ms: number; end_ms: number; text: string }[],
  start: number,
  end: number,
): string | null {
  const text = segments
    .filter((s) => s.start_ms < end && s.end_ms > start)
    .map((s) => s.text.trim())
    .filter(Boolean)
    .join(' ');
  return text || null;
}

/** The current work of a request for this kind of task, or null when there is none yet. */
export async function submissionContent(input: {
  kind: WorkKind;
  requestId: string;
  fileId: string | null;
}): Promise<SubmissionContent | null> {
  if (input.kind === 'transcript') {
    if (!input.fileId) return null;
    const t = await repo.transcript(input.requestId, input.fileId);
    if (!t) return null;
    const speakers = new Map(t.transcript_speakers.map((s) => [s.id, s]));
    return {
      kind: 'transcript',
      version: t.version,
      transcript: { id: t.id, status: t.status, style: t.style, language: t.languages },
      track: null,
      segments: t.segments.map((s) => ({
        id: s.id,
        seq: s.seq,
        start_ms: Number(s.start_ms),
        end_ms: Number(s.end_ms),
        speaker: s.speaker_id ? (speakers.get(s.speaker_id) ?? null) : null,
        text: s.text,
        is_unclear: s.is_unclear,
        updated_at: s.updated_at,
      })),
      cues: null,
    };
  }
  const track = await repo.track(input.requestId);
  if (!track) return null;
  // Source text: the transcript, when the subtitles are in another language (a translation).
  const transcript = input.fileId ? await repo.transcript(input.requestId, input.fileId) : null;
  const source =
    transcript && transcript.language_id !== track.language_id
      ? transcript.segments.map((s) => ({
          start_ms: Number(s.start_ms),
          end_ms: Number(s.end_ms),
          text: s.text,
        }))
      : null;
  return {
    kind: 'subtitles',
    version: track.version,
    transcript: null,
    track: {
      id: track.id,
      status: track.status,
      format: track.format,
      language: track.languages,
      style: track.style_config,
    },
    segments: null,
    cues: track.cues.map((c) => {
      const start = Number(c.start_ms);
      const end = Number(c.end_ms);
      return {
        id: c.id,
        seq: c.seq,
        start_ms: start,
        end_ms: end,
        text: c.text,
        char_count: c.char_count,
        reading_speed_cps: c.reading_speed_cps === null ? null : c.reading_speed_cps.toFixed(2),
        source_text: source ? overlappingText(source, start, end) : null,
        updated_at: c.updated_at,
      };
    }),
  };
}

/* ------------------------------------------------------------------------- */
/* Snapshots of each submission (storage)                                    */
/* ------------------------------------------------------------------------- */

/**
 * A warning of the automatic checks, as the linguist saw it at submit (subtitle cue or
 * transcript segment; limit and value null when the rule has no number).
 */
export interface SubmissionWarning {
  code: string;
  message: string;
  seq?: number;
  cue_id?: string | null;
  segment_id?: string | null;
  limit?: number | null;
  value?: number | null;
}

export interface SubmissionSnapshot extends SubmissionContent {
  round: number;
  submitted_at: string;
  /** The submit's warnings (Prompt B7); absent in snapshots stored before. */
  warnings?: SubmissionWarning[];
}

export const snapshotKey = (taskId: string, round: number) =>
  `reviews/tasks/${taskId}/round-${round}.json`;

/**
 * Copies the work just submitted to storage. Never fails the submit: a storage error is logged
 * (task id only) and previous_submission is then null for that round.
 */
export async function saveSubmissionSnapshot(input: {
  taskId: string;
  kind: WorkKind;
  requestId: string;
  fileId: string | null;
  /** The automatic checks' warnings at this submit, shown to the reviewer. */
  warnings?: SubmissionWarning[];
}): Promise<void> {
  try {
    const [content, times] = await Promise.all([
      submissionContent(input),
      repo.submissionTimes(input.taskId),
    ]);
    if (!content || !times.length) return;
    const snapshot: SubmissionSnapshot = {
      ...content,
      round: times.length,
      submitted_at: times[times.length - 1].toISOString(),
      ...(input.warnings && { warnings: input.warnings }),
    };
    await storage().putObject(
      snapshotKey(input.taskId, snapshot.round),
      Buffer.from(JSON.stringify(snapshot)),
      'application/json',
    );
  } catch (err) {
    logger.warn(
      { event: 'review.snapshot_failed', task_id: input.taskId, err: (err as Error).name },
      'Could not store the submission snapshot',
    );
  }
}

/** A stored snapshot, or null when there is none (or it cannot be read). */
export async function readSubmissionSnapshot(
  taskId: string,
  round: number,
): Promise<SubmissionSnapshot | null> {
  if (round < 1) return null;
  try {
    const stream = await storage().getObjectStream(snapshotKey(taskId, round));
    if (!stream) return null;
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(chunk as Buffer);
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as SubmissionSnapshot;
  } catch (err) {
    logger.warn(
      { event: 'review.snapshot_unreadable', task_id: taskId, round, err: (err as Error).name },
      'Could not read a submission snapshot',
    );
    return null;
  }
}

/**
 * The automatic checks' warnings of submitted work, for snapshots stored before Prompt B7 (or
 * a submit whose snapshot could not be stored): computed with the editor's checks and the
 * current limits, every problem listed (none blocks here). New submissions keep the list the
 * linguist saw (SubmissionSnapshot.warnings).
 */
export function computeSubmissionWarnings(
  content: Pick<SubmissionContent, 'segments' | 'cues'>,
  limits: QualityCheckLimits,
  mediaDurationMs: number | null,
): SubmissionWarning[] {
  if (content.cues) {
    const { errors, warnings } = checkTrack(content.cues, limits);
    return [...errors, ...warnings];
  }
  const segments = (content.segments ?? []).map((s) => ({
    id: s.id,
    seq: s.seq,
    start_ms: s.start_ms,
    end_ms: s.end_ms,
    text: s.text,
    speaker_id: s.speaker?.id ?? null,
    is_unclear: s.is_unclear,
  }));
  const speakers = new Set(segments.map((s) => s.speaker_id).filter(Boolean)).size;
  const { errors, warnings } = submitChecks({
    segments,
    speakerCount: speakers,
    durationMs: mediaDurationMs,
  });
  return [...errors, ...warnings];
}

export const taskReviewService = {
  reviews: async (taskId: string) => (await repo.reviews(taskId)).map(parseReview),
  submissionTimes: (taskId: string) => repo.submissionTimes(taskId),
  createReview: (...args: Parameters<typeof repo.createReview>) => repo.createReview(...args),
  targetIds: (...args: Parameters<typeof repo.targetIds>) => repo.targetIds(...args),
  submissionCounts: (...args: Parameters<typeof repo.submissionCounts>) =>
    repo.submissionCounts(...args),
};
