import { cueRules } from '../modules/work/subtitle-checks.js';
import { overlaps } from '../modules/work/transcript-checks.js';
import type { QualityCheckLimits } from './settings.service.js';

/*
 * The automatic checks shown to reviewers next to submitted work (GET /admin/tasks/{id}/work).
 * Pure functions, no database. Limits come from the settings quality.checks.* (see
 * settingsService.qualityCheckLimits). Each check counts the lines that fail it and lists
 * their ids, so the review screen can jump to them. Since Prompt B7 the counts come from the
 * editor's own rules (cueRules for subtitles, overlaps for transcripts), so the reviewer and
 * the linguist always see the same problems.
 */

export interface CheckItem {
  id: string;
  start_ms: number;
  end_ms: number;
  text: string;
}

/** One check: how many lines fail it and which ones (null: the check does not apply). */
export interface CheckResult {
  count: number;
  ids: string[];
}

export interface ChecksSummary {
  limits: QualityCheckLimits;
  /** Number of segments or cues checked. */
  total: number;
  /** Lines with no text. */
  empty: CheckResult;
  /** Lines that start before the previous one ends. */
  overlaps: CheckResult;
  /** Cues read faster than limits.max_cps (subtitles only; null for transcripts). */
  over_max_cps: CheckResult | null;
  /** Cues with a line over limits.max_chars_per_line, or more than max_lines_per_cue lines. */
  long_lines: CheckResult | null;
  /** Cues closer than limits.min_gap_ms to the previous one (a gap of 0 is fine). */
  small_gaps: CheckResult | null;
  /** Number of lines with at least one problem. */
  lines_with_problems: number;
}

const chars = (text: string) =>
  text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    .join('').length;

/** Characters per second, two decimals (0 for a cue with no duration). */
export function cps(item: CheckItem): number {
  const seconds = (item.end_ms - item.start_ms) / 1000;
  if (seconds <= 0) return 0;
  return Math.round((chars(item.text) / seconds) * 100) / 100;
}

function collect(items: readonly CheckItem[], test: (item: CheckItem, i: number) => boolean) {
  const ids = items.filter((item, i) => test(item, i)).map((item) => item.id);
  return { count: ids.length, ids };
}

/**
 * Checks in the given order. Transcripts get the empty and overlap checks (with the editor's
 * overlap tolerance); subtitles get every check, from the editor's rules with a strict overlap.
 */
export function reviewChecks(
  kind: 'transcript' | 'subtitles',
  items: readonly CheckItem[],
  limits: QualityCheckLimits,
): ChecksSummary {
  const empty = collect(items, (item) => chars(item.text) === 0);
  let overlapping: CheckResult;
  let overMaxCps: CheckResult | null = null;
  let longLines: CheckResult | null = null;
  let smallGaps: CheckResult | null = null;
  if (kind === 'transcript') {
    const found = new Set(
      overlaps(
        items.map((item, i) => ({
          ...item,
          seq: i + 1,
          speaker_id: null,
          is_unclear: false,
        })),
      ).map((issue) => issue.segment_id),
    );
    overlapping = collect(items, (item) => found.has(item.id));
  } else {
    const codes = items.map((item, i) =>
      cueRules(
        { ...item, seq: i + 1 },
        i > 0 ? { ...items[i - 1], seq: i } : undefined,
        limits,
      ).map((r) => r.code),
    );
    const has = (...wanted: string[]) =>
      collect(items, (_, i) => codes[i].some((code) => wanted.includes(code)));
    overlapping = has('OVERLAP');
    overMaxCps = has('READING_SPEED_TOO_HIGH');
    longLines = has('LINE_TOO_LONG', 'TOO_MANY_LINES');
    smallGaps = has('GAP_TOO_SMALL');
  }
  const flagged = new Set(
    [empty, overlapping, overMaxCps, longLines, smallGaps].flatMap((r) => r?.ids ?? []),
  );
  return {
    limits,
    total: items.length,
    empty,
    overlaps: overlapping,
    over_max_cps: overMaxCps,
    long_lines: longLines,
    small_gaps: smallGaps,
    lines_with_problems: flagged.size,
  };
}
