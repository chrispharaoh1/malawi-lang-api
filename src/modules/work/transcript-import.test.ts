import { describe, expect, it } from 'vitest';
import { transcriptToCues, type ImportLimits, type SegmentForImport } from './transcript-import.js';

const LIMITS: ImportLimits = {
  maxCharsPerLine: 42,
  maxLinesPerCue: 2,
  minDurationMs: 1000,
  maxDurationMs: 7000,
  minGapMs: 80,
};
const seg = (id: string, start: number, end: number, text: string, speaker: string | null = null) =>
  ({ id, start_ms: start, end_ms: end, text, speaker }) satisfies SegmentForImport;

function expectValid(cues: { start_ms: number; end_ms: number; text: string }[]) {
  for (const [i, c] of cues.entries()) {
    expect(c.end_ms).toBeGreaterThan(c.start_ms);
    expect(c.text.trim()).not.toBe('');
    const lines = c.text.split('\n');
    expect(lines.length).toBeLessThanOrEqual(LIMITS.maxLinesPerCue);
    for (const line of lines) expect(line.length).toBeLessThanOrEqual(LIMITS.maxCharsPerLine);
    const next = cues[i + 1];
    if (next) {
      // No overlap; a gap is 0 or at least min_gap_ms.
      const gap = next.start_ms - c.end_ms;
      expect(gap).toBeGreaterThanOrEqual(0);
      expect(gap === 0 || gap >= LIMITS.minGapMs).toBe(true);
    }
  }
}

describe('transcriptToCues', () => {
  it('keeps a short segment as one cue with its times', () => {
    const { cues, warnings } = transcriptToCues([seg('a', 1000, 3500, 'Moni nonse.')], [], LIMITS);
    expect(cues).toEqual([{ start_ms: 1000, end_ms: 3500, text: 'Moni nonse.' }]);
    expect(warnings).toEqual([]);
  });

  it('splits a long segment at sentence ends first, sharing time by text length', () => {
    const text =
      'Welcome to the morning programme on the radio today. ' +
      'We talk about farming, the rains and the markets in the central region. ' +
      'Our first guest has grown maize near Lilongwe for twenty years.';
    const { cues } = transcriptToCues([seg('a', 0, 20_000, text)], [], LIMITS);
    expect(cues.length).toBeGreaterThan(1);
    expectValid(cues);
    expect(cues[0].start_ms).toBe(0);
    expect(cues.at(-1)!.end_ms).toBe(20_000);
    // Sentence boundaries are kept: every cue but the last ends a sentence or a clause.
    for (const c of cues.slice(0, -1)) expect(c.text).toMatch(/[.,!?]$/);
    // No words are lost.
    expect(cues.map((c) => c.text.replace(/\n/g, ' ')).join(' ')).toBe(text);
    for (const c of cues) expect(c.end_ms - c.start_ms).toBeLessThanOrEqual(LIMITS.maxDurationMs);
  });

  it('never overlaps, even when the transcript segments do', () => {
    const { cues } = transcriptToCues(
      [
        seg('a', 0, 3000, 'First part.'),
        seg('b', 2500, 5000, 'Second part.'),
        seg('c', 5030, 7000, 'Third.'),
      ],
      [],
      LIMITS,
    );
    expect(cues).toHaveLength(3);
    expectValid(cues);
  });

  it('drops empty segments with a warning and moves speaker labels out of the text', () => {
    const { cues, warnings } = transcriptToCues(
      [seg('a', 0, 2000, '   '), seg('b', 2000, 4500, 'Speaker 1: Zikomo kwambiri.', 'Chisomo')],
      ['Speaker 1'],
      LIMITS,
    );
    expect(cues).toEqual([
      { start_ms: 2000, end_ms: 4500, text: 'Zikomo kwambiri.', speaker: 'Chisomo' },
    ]);
    expect(warnings).toEqual([
      expect.objectContaining({ code: 'EMPTY_SEGMENT_SKIPPED', segment_id: 'a' }),
    ]);
  });

  it('lengthens a too-short cue when there is room', () => {
    const { cues } = transcriptToCues(
      [seg('a', 0, 400, 'Inde.'), seg('b', 5000, 7000, 'Ayi.')],
      [],
      LIMITS,
    );
    expect(cues[0].end_ms - cues[0].start_ms).toBeGreaterThanOrEqual(LIMITS.minDurationMs);
    expectValid(cues);
  });
});
