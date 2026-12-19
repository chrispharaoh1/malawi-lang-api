import { MIN_COVERAGE, OVERLAP_TOLERANCE_MS, UNCLEAR_MARKER } from '../../config/transcripts.js';

/*
 * Pure checks on transcript segments: saving (overlaps) and submitting (automatic checks).
 * No database access: the service passes the segments in.
 */

export interface SegmentForCheck {
  id?: string | null;
  seq: number;
  start_ms: number;
  end_ms: number;
  text: string;
  speaker_id: string | null;
  is_unclear: boolean;
}

export interface CheckIssue {
  code: string;
  message: string;
  seq?: number;
  segment_id?: string | null;
  /** What was measured (see the code); null when the rule has no number. */
  limit?: number | null;
  value?: number | null;
}

/** Pairs of neighbouring segments (in seq order) that overlap by more than the tolerance. */
export function overlaps(segments: readonly SegmentForCheck[]): CheckIssue[] {
  const issues: CheckIssue[] = [];
  for (let i = 1; i < segments.length; i += 1) {
    const previous = segments[i - 1];
    const current = segments[i];
    if (current.start_ms < previous.end_ms - OVERLAP_TOLERANCE_MS) {
      issues.push({
        code: 'OVERLAP',
        message: `Segment ${current.seq} starts before segment ${previous.seq} ends (more than ${OVERLAP_TOLERANCE_MS} ms)`,
        seq: current.seq,
        segment_id: current.id ?? null,
        limit: OVERLAP_TOLERANCE_MS,
        value: previous.end_ms - current.start_ms,
      });
    }
  }
  return issues;
}

/** Milliseconds of media covered by at least one segment (overlaps counted once). */
export function coveredMs(segments: readonly SegmentForCheck[]): number {
  const sorted = [...segments].sort((a, b) => a.start_ms - b.start_ms);
  let total = 0;
  let end = -Infinity;
  for (const s of sorted) {
    const start = Math.max(s.start_ms, end);
    if (s.end_ms > start) total += s.end_ms - start;
    end = Math.max(end, s.end_ms);
  }
  return total;
}

/**
 * Automatic checks before a transcribe task is submitted. Since Prompt B7 every problem is a
 * warning (shown, stored with the submission for the reviewer) unless its code is in
 * `blocking` (setting quality.checks.block_submit). Only NO_SEGMENTS always blocks: there is
 * nothing to review.
 */
export function submitChecks(
  input: {
    segments: readonly SegmentForCheck[];
    speakerCount: number;
    durationMs: number | null;
  },
  blocking: ReadonlySet<string> = new Set(),
): { errors: CheckIssue[]; warnings: CheckIssue[] } {
  const { segments, speakerCount, durationMs } = input;
  const errors: CheckIssue[] = [];
  const warnings: CheckIssue[] = [];
  if (!segments.length) {
    errors.push({
      code: 'NO_SEGMENTS',
      message: 'The transcript has no segments',
      limit: null,
      value: null,
    });
    return { errors, warnings };
  }
  const issues: CheckIssue[] = [];
  const at = (s: SegmentForCheck) => ({ seq: s.seq, segment_id: s.id ?? null });
  for (const s of segments) {
    if (!s.text.trim()) {
      issues.push({
        code: 'EMPTY_TEXT',
        message: `Segment ${s.seq} has no text`,
        ...at(s),
        limit: null,
        value: null,
      });
    }
    if (durationMs !== null && s.end_ms > durationMs + OVERLAP_TOLERANCE_MS) {
      issues.push({
        code: 'BEYOND_MEDIA_END',
        message: `Segment ${s.seq} ends after the end of the media`,
        ...at(s),
        limit: durationMs,
        value: s.end_ms,
      });
    }
    if (s.is_unclear && !s.text.toLowerCase().includes(UNCLEAR_MARKER)) {
      issues.push({
        code: 'UNCLEAR_WITHOUT_MARKER',
        message: `Segment ${s.seq} is flagged unclear: resolve it or mark the words with ${UNCLEAR_MARKER}`,
        ...at(s),
        limit: null,
        value: null,
      });
    }
    if (speakerCount > 1 && !s.speaker_id) {
      issues.push({
        code: 'MISSING_SPEAKER',
        message: `Segment ${s.seq} has no speaker`,
        ...at(s),
        limit: null,
        value: null,
      });
    }
  }
  issues.push(...overlaps(segments));
  if (durationMs) {
    const coverage = coveredMs(segments) / durationMs;
    if (coverage < MIN_COVERAGE) {
      issues.push({
        code: 'LOW_COVERAGE',
        message: `Segments cover ${Math.floor(coverage * 100)}% of the media (expected at least ${MIN_COVERAGE * 100}%)`,
        limit: MIN_COVERAGE * 100,
        value: Math.floor(coverage * 100),
      });
    }
  }
  for (const issue of issues) (blocking.has(issue.code) ? errors : warnings).push(issue);
  return { errors, warnings };
}
