import {
  MAX_CUE_DURATION_MS,
  MIN_CUE_DURATION_MS,
  QUALITY_CHECK_DEFAULTS,
  READING_SPEED_WARN_CPS,
} from '../../config/subtitle-rules.js';

/**
 * The limits the checks use: the settings quality.checks.* (settingsService.qualityCheckLimits),
 * the same ones the reviewer's checks use. Left out, the defaults (QUALITY_CHECK_DEFAULTS).
 */
export interface CheckLimits {
  max_cps: number;
  max_chars_per_line: number;
  max_lines_per_cue: number;
  min_gap_ms: number;
}

/*
 * Pure subtitle checks: derived fields of one cue (stored on every save) and the quality
 * check of a whole track (POST .../check and submit). No database access.
 */

export interface CueForCheck {
  id?: string | null;
  seq: number;
  start_ms: number;
  end_ms: number;
  text: string;
}

export interface CueIssue {
  code: string;
  message: string;
  seq: number;
  cue_id: string | null;
}

/** Lines as shown: Windows or Mac line endings become \n, spaces at line ends removed. */
export function cueLines(text: string): string[] {
  return text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((l) => l.trim());
}

/** Characters on screen: line breaks do not count. */
export const charCount = (text: string) => cueLines(text).join('').length;

/** Characters per second, two decimals (0 for a cue with no duration). */
export function readingSpeed(text: string, startMs: number, endMs: number): number {
  const seconds = (endMs - startMs) / 1000;
  if (seconds <= 0) return 0;
  return Math.min(999.99, Math.round((charCount(text) / seconds) * 100) / 100);
}

type Rule = { code: string; blocking: boolean; message: string };

/** Problems of one cue on its own, and the gap/overlap with the cue before it. */
function cueRules(
  cue: CueForCheck,
  previous: CueForCheck | undefined,
  limits: CheckLimits = QUALITY_CHECK_DEFAULTS,
): Rule[] {
  const rules: Rule[] = [];
  // A warning below the maximum: 20 characters per second, or the maximum when it is lower.
  const warnCps = Math.min(READING_SPEED_WARN_CPS, limits.max_cps);
  const lines = cueLines(cue.text);
  const duration = cue.end_ms - cue.start_ms;
  if (!charCount(cue.text)) {
    rules.push({ code: 'EMPTY_TEXT', blocking: true, message: 'The cue has no text' });
  }
  if (lines.length > limits.max_lines_per_cue) {
    rules.push({
      code: 'TOO_MANY_LINES',
      blocking: true,
      message: `More than ${limits.max_lines_per_cue} lines`,
    });
  }
  if (lines.some((l) => l.length > limits.max_chars_per_line)) {
    rules.push({
      code: 'LINE_TOO_LONG',
      blocking: true,
      message: `A line has more than ${limits.max_chars_per_line} characters`,
    });
  }
  const cps = readingSpeed(cue.text, cue.start_ms, cue.end_ms);
  if (cps > limits.max_cps) {
    rules.push({
      code: 'READING_SPEED_TOO_HIGH',
      blocking: true,
      message: `Reading speed ${cps} characters per second (maximum ${limits.max_cps})`,
    });
  } else if (cps > warnCps) {
    rules.push({
      code: 'READING_SPEED_HIGH',
      blocking: false,
      message: `Reading speed ${cps} characters per second (aim for ${warnCps} or less)`,
    });
  }
  if (duration < MIN_CUE_DURATION_MS) {
    rules.push({
      code: 'TOO_SHORT',
      blocking: true,
      message: `On screen for ${duration} ms (minimum ${MIN_CUE_DURATION_MS})`,
    });
  }
  if (duration > MAX_CUE_DURATION_MS) {
    rules.push({
      code: 'TOO_LONG',
      blocking: true,
      message: `On screen for ${duration} ms (maximum ${MAX_CUE_DURATION_MS})`,
    });
  }
  if (previous) {
    const gap = cue.start_ms - previous.end_ms;
    if (gap < 0) {
      rules.push({
        code: 'OVERLAP',
        blocking: true,
        message: `Starts ${-gap} ms before cue ${previous.seq} ends`,
      });
    } else if (gap > 0 && gap < limits.min_gap_ms) {
      rules.push({
        code: 'GAP_TOO_SMALL',
        blocking: true,
        message: `Only ${gap} ms after cue ${previous.seq} (minimum ${limits.min_gap_ms}, or 0)`,
      });
    }
  }
  return rules;
}

/** Stored per cue on every save: char_count, reading_speed_cps and warnings (codes). */
export function derivedFields(
  cue: CueForCheck,
  previous: CueForCheck | undefined,
  limits?: CheckLimits,
) {
  return {
    char_count: Math.min(32767, charCount(cue.text)),
    reading_speed_cps: readingSpeed(cue.text, cue.start_ms, cue.end_ms),
    warnings: cueRules(cue, previous, limits).map((r) => r.code),
  };
}

/** Check of a whole track (cues in seq order): blocking errors and warnings, each per cue. */
export function checkTrack(
  cues: readonly CueForCheck[],
  limits?: CheckLimits,
): {
  errors: CueIssue[];
  warnings: CueIssue[];
} {
  const errors: CueIssue[] = [];
  const warnings: CueIssue[] = [];
  cues.forEach((cue, i) => {
    for (const rule of cueRules(cue, cues[i - 1], limits)) {
      (rule.blocking ? errors : warnings).push({
        code: rule.code,
        message: `Cue ${cue.seq}: ${rule.message}`,
        seq: cue.seq,
        cue_id: cue.id ?? null,
      });
    }
  });
  return { errors, warnings };
}
