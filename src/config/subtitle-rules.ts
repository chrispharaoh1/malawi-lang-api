/*
 * Subtitle quality rules (subtitle editor checks, per-cue warnings and submit). Tune here.
 */

/** Characters per line (line breaks do not count). */
export const MAX_CHARS_PER_LINE = 42;
export const MAX_LINES_PER_CUE = 2;

/** Reading speed in characters per second: over WARN is a warning, over MAX blocks. */
export const READING_SPEED_WARN_CPS = 20;
export const READING_SPEED_MAX_CPS = 25;

/** Time on screen of one cue (ms). */
export const MIN_CUE_DURATION_MS = 1000;
export const MAX_CUE_DURATION_MS = 7000;

/** Smallest gap between two cues (ms). Touching cues (gap 0) are allowed. */
export const MIN_GAP_MS = 80;

/**
 * Defaults of the automatic checks shown to reviewers (GET /admin/tasks/{id}/work); each can be
 * changed with the setting quality.checks.<name>. The editor's checks (cue warnings, POST
 * .../check and submit) use the same settings since Prompt B6; the duration limits and the
 * reading-speed warning (20) stay constants.
 */
export const QUALITY_CHECK_DEFAULTS = {
  max_cps: READING_SPEED_MAX_CPS,
  max_chars_per_line: MAX_CHARS_PER_LINE,
  max_lines_per_cue: MAX_LINES_PER_CUE,
  min_gap_ms: MIN_GAP_MS,
} as const;

/**
 * Codes of the editor's automatic checks (subtitle cues and transcript segments). Since
 * Prompt B7 they are warnings: a submit goes ahead with them and stores them for the reviewer.
 * Setting quality.checks.block_submit brings back blocking: true for BLOCKING_BEFORE_B7, or a
 * list of these codes.
 */
export const CHECK_CODES = [
  'EMPTY_TEXT',
  'TOO_MANY_LINES',
  'LINE_TOO_LONG',
  'READING_SPEED_TOO_HIGH',
  'READING_SPEED_HIGH',
  'TOO_SHORT',
  'TOO_LONG',
  'OVERLAP',
  'GAP_TOO_SMALL',
  'BEYOND_MEDIA_END',
  'UNCLEAR_WITHOUT_MARKER',
  'MISSING_SPEAKER',
  'LOW_COVERAGE',
] as const;
export type CheckCode = (typeof CHECK_CODES)[number];

/** The checks that refused a submit before Prompt B7 (quality.checks.block_submit true). */
export const BLOCKING_BEFORE_B7: readonly CheckCode[] = [
  'EMPTY_TEXT',
  'TOO_MANY_LINES',
  'LINE_TOO_LONG',
  'READING_SPEED_TOO_HIGH',
  'TOO_SHORT',
  'TOO_LONG',
  'OVERLAP',
  'GAP_TOO_SMALL',
  'BEYOND_MEDIA_END',
  'UNCLEAR_WITHOUT_MARKER',
  'MISSING_SPEAKER',
];

/** Editor limits. */
export const MAX_CUE_TEXT = 500;
export const MAX_CUES_PER_SAVE = 3000;

/** Task types that work on subtitles (subtitling orders only). */
export const SUBTITLE_TASK_TYPES: readonly string[] = ['subtitle_timing', 'proofread'];
export const SUBTITLE_SERVICES: readonly string[] = ['subtitling'];
