/** One subtitle cue for the in-browser preview. */
export interface Cue {
  index: number;
  start_ms: number;
  end_ms: number;
  text: string;
}

/** A byte-order mark at the start of the text (written as a code point, not the character). */
export const BOM = new RegExp(`^${String.fromCharCode(0xfeff)}`);

// 00:01:02,345 (SRT) or 00:01:02.345 / 01:02.345 (WebVTT).
const TIME = String.raw`(?:(\d{1,3}):)?(\d{1,2}):(\d{2})[,.](\d{1,3})`;
const TIMING = new RegExp(String.raw`^\s*${TIME}\s*-->\s*${TIME}`);

function toMs(h: string | undefined, m: string, s: string, ms: string): number {
  return ((Number(h ?? 0) * 60 + Number(m)) * 60 + Number(s)) * 1000 + Number(ms.padEnd(3, '0'));
}

/**
 * Reads SRT or WebVTT text into cues. Lenient: blocks without a timing line (the WEBVTT
 * header, NOTE, STYLE and REGION blocks, cue numbers) are skipped; cue settings after the
 * timing are ignored. Cues are numbered 1, 2, 3 in file order.
 */
export function parseSubtitles(text: string): Cue[] {
  const cues: Cue[] = [];
  const blocks = text
    .replace(BOM, '')
    .replace(/\r\n?/g, '\n')
    .split(/\n{2,}/);
  for (const block of blocks) {
    const lines = block.split('\n');
    const timingAt = lines.findIndex((line) => TIMING.test(line));
    if (timingAt === -1) continue;
    const match = TIMING.exec(lines[timingAt])!;
    const [, h1, m1, s1, ms1, h2, m2, s2, ms2] = match;
    cues.push({
      index: cues.length + 1,
      start_ms: toMs(h1, m1, s1, ms1),
      end_ms: toMs(h2, m2, s2, ms2),
      text: lines
        .slice(timingAt + 1)
        .join('\n')
        .trim(),
    });
  }
  return cues;
}
