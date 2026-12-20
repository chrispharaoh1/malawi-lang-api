/*
 * Transcript -> proposed subtitle cues (GET /work/subtitle-tracks/{id}/transcript-import,
 * Prompt B8). Pure: no database access, nothing is saved.
 *
 * Rules:
 *  - each segment keeps its start and end time;
 *  - a segment that breaks the subtitle limits (characters per line x lines per cue, or the
 *    longest time on screen) is split at sentence ends first, then commas (, ; :), then
 *    spaces, as near the middle as possible; its time is shared by text length;
 *  - pieces shorter than the minimum duration get time from the longer pieces of the same
 *    segment, then from the gap after (or before) them;
 *  - cues never overlap; a gap under the minimum gap is closed (touching cues are allowed);
 *  - empty text is dropped; speaker labels ("Speaker 1:", "MARIA:") are taken out of the
 *    text and returned in `speaker`;
 *  - lines are wrapped to the line length, as evenly as possible.
 * What cannot be fixed (a single word longer than a line, a sentence too long to split, a
 * segment too short for its pieces) is reported in warnings, never refused.
 */

export interface ImportLimits {
  maxCharsPerLine: number;
  maxLinesPerCue: number;
  minDurationMs: number;
  maxDurationMs: number;
  minGapMs: number;
}

export interface SegmentForImport {
  id: string;
  start_ms: number;
  end_ms: number;
  text: string;
  /** The speaker's name, else label; null without a speaker. */
  speaker: string | null;
}

export interface ProposedCue {
  start_ms: number;
  end_ms: number;
  text: string;
  speaker?: string;
}

export interface ImportWarning {
  /** The same codes as the subtitle check where they mean the same thing. */
  code:
    | 'EMPTY_SEGMENT_SKIPPED'
    | 'LINE_TOO_LONG'
    | 'TOO_MANY_LINES'
    | 'TOO_LONG'
    | 'TOO_SHORT'
    | 'TRACK_HAS_CUES';
  message: string;
  /** 1-based position of the proposed cue, or null for a segment that gave no cue. */
  seq: number | null;
  segment_id: string | null;
}

const normalize = (text: string) => text.replace(/\s+/g, ' ').trim();

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Removes a leading speaker label: one of the transcript's speakers, or "Speaker 2:". */
export function stripSpeakerLabel(text: string, labels: readonly string[]): string {
  let out = text;
  const known = [...labels]
    .filter((l) => l.trim())
    .sort((a, b) => b.length - a.length)
    .map(escapeRegExp);
  const patterns = [
    ...(known.length
      ? [new RegExp(`^\\s*\\[?(?:${known.join('|')})\\]?\\s*[:\\-\u2013\u2014]\\s*`, 'i')]
      : []),
    /^\s*\[?(?:speaker|spk)\s*\d+\]?\s*[:\-\u2013\u2014]\s*/i,
  ];
  for (const pattern of patterns) out = out.replace(pattern, '');
  return out;
}

/** Greedy wrap at `width`; a word longer than the width stays whole on its own line. */
function greedyWrap(text: string, width: number): string[] {
  const lines: string[] = [];
  let line = '';
  for (const word of text.split(' ')) {
    if (!line) line = word;
    else if (line.length + 1 + word.length <= width) line += ` ${word}`;
    else {
      lines.push(line);
      line = word;
    }
  }
  if (line) lines.push(line);
  return lines;
}

/**
 * One line when the text fits on one; else lines as even as possible within the limits (the
 * narrowest width that still fits).
 */
export function wrapLines(text: string, limits: ImportLimits): string[] {
  const max = limits.maxCharsPerLine;
  const lines = limits.maxLinesPerCue;
  if (text.length <= max) return [text];
  for (let width = Math.max(1, Math.ceil(text.length / lines)); width < max; width += 1) {
    const wrapped = greedyWrap(text, width);
    if (wrapped.length <= lines && wrapped.every((l) => l.length <= width)) return wrapped;
  }
  return greedyWrap(text, max);
}

function fitsLayout(text: string, limits: ImportLimits): boolean {
  const lines = greedyWrap(text, limits.maxCharsPerLine);
  return (
    lines.length <= limits.maxLinesPerCue && lines.every((l) => l.length <= limits.maxCharsPerLine)
  );
}

/**
 * Where to cut: after a sentence end, else after a comma (or ; :), as near the middle as
 * possible but not in the outer fifth; else the space nearest the middle. null: one word.
 */
export function bestCut(text: string): number | null {
  const mid = text.length / 2;
  const nearest = (cuts: number[]) =>
    cuts.length ? cuts.reduce((a, b) => (Math.abs(b - mid) < Math.abs(a - mid) ? b : a)) : null;
  const inWindow = (cut: number) => cut >= text.length * 0.2 && cut <= text.length * 0.8;
  const after = (chars: RegExp) => {
    const cuts: number[] = [];
    for (let i = 0; i < text.length - 1; i += 1) {
      if (chars.test(text[i]) && text[i + 1] === ' ') cuts.push(i + 1);
    }
    return cuts.filter(inWindow);
  };
  const sentence = nearest(after(/[.!?\u2026]/));
  if (sentence !== null) return sentence;
  const comma = nearest(after(/[,;:]/));
  if (comma !== null) return comma;
  const spaces: number[] = [];
  for (let i = 1; i < text.length - 1; i += 1) if (text[i] === ' ') spaces.push(i);
  return nearest(spaces);
}

/** Splits text until every piece fits the layout and (by its share of the time) the duration. */
function splitPieces(text: string, msPerChar: number, limits: ImportLimits): string[] {
  const tooLong = text.length * msPerChar > limits.maxDurationMs;
  if (fitsLayout(text, limits) && !tooLong) return [text];
  const cut = bestCut(text);
  if (cut === null) return [text];
  const left = text.slice(0, cut).trim();
  const right = text.slice(cut).trim();
  if (!left || !right) return [text];
  return [...splitPieces(left, msPerChar, limits), ...splitPieces(right, msPerChar, limits)];
}

/**
 * Durations of the pieces of one segment: by text length, then pieces under the minimum take
 * time from the others (only when the segment is long enough for all of them).
 */
function shareTime(total: number, weights: readonly number[], minMs: number): number[] {
  const n = weights.length;
  const sum = weights.reduce((a, b) => a + b, 0) || n;
  let durations = weights.map((w) => (total * (w || 1)) / sum);
  if (total < n * minMs) return durations;
  const fixed = new Set<number>();
  for (let round = 0; round < n; round += 1) {
    const short = durations.flatMap((d, i) => (!fixed.has(i) && d < minMs ? [i] : []));
    if (!short.length) break;
    short.forEach((i) => fixed.add(i));
    const free = total - fixed.size * minMs;
    const freeWeight = weights.reduce((a, w, i) => (fixed.has(i) ? a : a + (w || 1)), 0);
    durations = weights.map((w, i) => (fixed.has(i) ? minMs : (free * (w || 1)) / freeWeight));
  }
  return durations;
}

export function transcriptToCues(
  segments: readonly SegmentForImport[],
  speakerLabels: readonly string[],
  limits: ImportLimits,
): { cues: ProposedCue[]; warnings: ImportWarning[] } {
  const warnings: ImportWarning[] = [];
  const drafts: (ProposedCue & { segmentId: string })[] = [];
  const ordered = [...segments].sort((a, b) => a.start_ms - b.start_ms || a.end_ms - b.end_ms);

  for (const segment of ordered) {
    const text = normalize(stripSpeakerLabel(segment.text, speakerLabels));
    if (!text || segment.end_ms <= segment.start_ms) {
      warnings.push({
        code: 'EMPTY_SEGMENT_SKIPPED',
        message: text ? 'A segment without duration was skipped' : 'An empty segment was skipped',
        seq: null,
        segment_id: segment.id,
      });
      continue;
    }
    const total = segment.end_ms - segment.start_ms;
    const pieces = splitPieces(text, total / text.length, limits);
    const durations = shareTime(
      total,
      pieces.map((p) => p.length),
      limits.minDurationMs,
    );
    let at = segment.start_ms;
    let used = 0;
    pieces.forEach((piece, i) => {
      used += durations[i];
      const end = i === pieces.length - 1 ? segment.end_ms : segment.start_ms + Math.round(used);
      drafts.push({
        start_ms: at,
        end_ms: end,
        text: piece,
        ...(segment.speaker ? { speaker: segment.speaker } : {}),
        segmentId: segment.id,
      });
      at = end;
    });
  }

  // Timing across cues: no overlaps, small gaps closed, short cues lengthened into free time.
  for (let i = 1; i < drafts.length; i += 1) {
    const prev = drafts[i - 1];
    const cue = drafts[i];
    if (cue.start_ms < prev.end_ms) {
      if (cue.start_ms > prev.start_ms) prev.end_ms = cue.start_ms;
      else cue.start_ms = prev.end_ms;
      if (cue.end_ms <= cue.start_ms) cue.end_ms = cue.start_ms + 1;
    } else if (cue.start_ms - prev.end_ms < limits.minGapMs) {
      prev.end_ms = cue.start_ms;
    }
  }
  for (let i = 0; i < drafts.length; i += 1) {
    const cue = drafts[i];
    if (cue.end_ms - cue.start_ms >= limits.minDurationMs) continue;
    // Later end, into the gap after; a gap left behind is 0 (touching) or at least min_gap.
    const next = drafts[i + 1];
    const wantedEnd = cue.start_ms + limits.minDurationMs;
    cue.end_ms = next && wantedEnd > next.start_ms - limits.minGapMs ? next.start_ms : wantedEnd;
    if (cue.end_ms - cue.start_ms >= limits.minDurationMs) continue;
    // Still short: earlier start, into the gap before (same rule).
    const prev = drafts[i - 1];
    const wantedStart = cue.end_ms - limits.minDurationMs;
    const earliest = prev ? prev.end_ms : 0;
    cue.start_ms =
      prev && wantedStart < prev.end_ms + limits.minGapMs
        ? Math.min(cue.start_ms, earliest)
        : Math.max(earliest, wantedStart);
  }

  const cues = drafts.map(({ segmentId, ...cue }, i) => {
    const seq = i + 1;
    const lines = wrapLines(cue.text, limits);
    if (lines.some((l) => l.length > limits.maxCharsPerLine)) {
      warnings.push({
        code: 'LINE_TOO_LONG',
        message: `Cue ${seq} has a word longer than ${limits.maxCharsPerLine} characters`,
        seq,
        segment_id: segmentId,
      });
    } else if (lines.length > limits.maxLinesPerCue) {
      warnings.push({
        code: 'TOO_MANY_LINES',
        message: `Cue ${seq} could not be split into ${limits.maxLinesPerCue} lines`,
        seq,
        segment_id: segmentId,
      });
    }
    const duration = cue.end_ms - cue.start_ms;
    if (duration > limits.maxDurationMs) {
      warnings.push({
        code: 'TOO_LONG',
        message: `Cue ${seq} stays on screen longer than ${limits.maxDurationMs / 1000} seconds`,
        seq,
        segment_id: segmentId,
      });
    } else if (duration < limits.minDurationMs) {
      warnings.push({
        code: 'TOO_SHORT',
        message: `Cue ${seq} is shorter than ${limits.minDurationMs / 1000} second(s)`,
        seq,
        segment_id: segmentId,
      });
    }
    return { ...cue, text: lines.join('\n') };
  });
  return { cues, warnings };
}
