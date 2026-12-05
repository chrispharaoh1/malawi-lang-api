import {
  MAX_CHARS_PER_LINE,
  MAX_CUE_DURATION_MS,
  MAX_LINES_PER_CUE,
  MIN_CUE_DURATION_MS,
  MIN_GAP_MS,
  READING_SPEED_MAX_CPS,
  READING_SPEED_WARN_CPS,
} from '../../config/subtitle-rules.js';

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
function cueRules(cue: CueForCheck, previous: CueForCheck | undefined): Rule[] {
  const rules: Rule[] = [];
  const lines = cueLines(cue.text);
  const duration = cue.end_ms - cue.start_ms;
  if (!charCount(cue.text)) {
    rules.push({ code: 'EMPTY_TEXT', blocking: true, message: 'The cue has no text' });
  }
  if (lines.length > MAX_LINES_PER_CUE) {
    rules.push({
      code: 'TOO_MANY_LINES',
      blocking: true,
      message: `More than ${MAX_LINES_PER_CUE} lines`,
    });
  }
  if (lines.some((l) => l.length > MAX_CHARS_PER_LINE)) {
    rules.push({
      code: 'LINE_TOO_LONG',
      blocking: true,
      message: `A line has more than ${MAX_CHARS_PER_LINE} characters`,
    });
  }
  const cps = readingSpeed(cue.text, cue.start_ms, cue.end_ms);
  if (cps > READING_SPEED_MAX_CPS) {
    rules.push({
      code: 'READING_SPEED_TOO_HIGH',
      blocking: true,
      message: `Reading speed ${cps} characters per second (maximum ${READING_SPEED_MAX_CPS})`,
    });
  } else if (cps > READING_SPEED_WARN_CPS) {
    rules.push({
      code: 'READING_SPEED_HIGH',
      blocking: false,
      message: `Reading speed ${cps} characters per second (aim for ${READING_SPEED_WARN_CPS} or less)`,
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
    } else if (gap > 0 && gap < MIN_GAP_MS) {
      rules.push({
        code: 'GAP_TOO_SMALL',
        blocking: true,
        message: `Only ${gap} ms after cue ${previous.seq} (minimum ${MIN_GAP_MS}, or 0)`,
      });
    }
  }
  return rules;
}

/** Stored per cue on every save: char_count, reading_speed_cps and warnings (codes). */
export function derivedFields(cue: CueForCheck, previous: CueForCheck | undefined) {
  return {
    char_count: Math.min(32767, charCount(cue.text)),
    reading_speed_cps: readingSpeed(cue.text, cue.start_ms, cue.end_ms),
    warnings: cueRules(cue, previous).map((r) => r.code),
  };
}

/** Check of a whole track (cues in seq order): blocking errors and warnings, each per cue. */
export function checkTrack(cues: readonly CueForCheck[]): {
  errors: CueIssue[];
  warnings: CueIssue[];
} {
  const errors: CueIssue[] = [];
  const warnings: CueIssue[] = [];
  cues.forEach((cue, i) => {
    for (const rule of cueRules(cue, cues[i - 1])) {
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
