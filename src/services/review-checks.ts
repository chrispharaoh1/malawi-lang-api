import { OVERLAP_TOLERANCE_MS } from '../config/transcripts.js';
import type { QualityCheckLimits } from './settings.service.js';

/*
 * The automatic checks shown to reviewers next to submitted work (GET /admin/tasks/{id}/work).
 * Pure functions, no database. Limits come from the settings quality.checks.* (see
 * settingsService.qualityCheckLimits). Each check counts the lines that fail it and lists
 * their ids, so the review screen can jump to them.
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

const lines = (text: string) =>
  text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((l) => l.trim());
const chars = (text: string) => lines(text).join('').length;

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
 * Checks in time order. Transcripts get the empty and overlap checks (with the editor's
 * overlap tolerance); subtitles get every check, with a strict overlap.
 */
export function reviewChecks(
  kind: 'transcript' | 'subtitles',
  items: readonly CheckItem[],
  limits: QualityCheckLimits,
): ChecksSummary {
  const tolerance = kind === 'transcript' ? OVERLAP_TOLERANCE_MS : 0;
  const empty = collect(items, (item) => chars(item.text) === 0);
  const overlaps = collect(
    items,
    (item, i) => i > 0 && item.start_ms < items[i - 1].end_ms - tolerance,
  );
  const subtitle = kind === 'subtitles';
  const overMaxCps = subtitle ? collect(items, (item) => cps(item) > limits.max_cps) : null;
  const longLines = subtitle
    ? collect(
        items,
        (item) =>
          lines(item.text).length > limits.max_lines_per_cue ||
          lines(item.text).some((l) => l.length > limits.max_chars_per_line),
      )
    : null;
  const smallGaps = subtitle
    ? collect(items, (item, i) => {
        if (i === 0) return false;
        const gap = item.start_ms - items[i - 1].end_ms;
        return gap > 0 && gap < limits.min_gap_ms;
      })
    : null;
  const flagged = new Set(
    [empty, overlaps, overMaxCps, longLines, smallGaps].flatMap((r) => r?.ids ?? []),
  );
  return {
    limits,
    total: items.length,
    empty,
    overlaps,
    over_max_cps: overMaxCps,
    long_lines: longLines,
    small_gaps: smallGaps,
    lines_with_problems: flagged.size,
  };
}
