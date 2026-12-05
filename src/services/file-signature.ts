/*
 * Checks the first bytes of a small upload against its extension, so a file renamed to .png
 * (an SVG or HTML page, for example) is refused even when the browser sends image/png.
 */

const startsWith = (buf: Buffer, bytes: readonly number[], offset = 0) =>
  bytes.every((b, i) => buf[offset + i] === b);
const ascii = (buf: Buffer, start: number, end: number) =>
  buf.subarray(start, end).toString('latin1');

const CHECKS: Record<string, (buf: Buffer) => boolean> = {
  png: (b) => startsWith(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  jpg: (b) => startsWith(b, [0xff, 0xd8, 0xff]),
  jpeg: (b) => startsWith(b, [0xff, 0xd8, 0xff]),
  webp: (b) => ascii(b, 0, 4) === 'RIFF' && ascii(b, 8, 12) === 'WEBP',
  pdf: (b) => ascii(b, 0, 5) === '%PDF-',
  wav: (b) => ascii(b, 0, 4) === 'RIFF' && ascii(b, 8, 12) === 'WAVE',
  // ID3 tag, or an MPEG audio frame sync (11 bits set).
  mp3: (b) => ascii(b, 0, 3) === 'ID3' || (b[0] === 0xff && ((b[1] ?? 0) & 0xe0) === 0xe0),
  m4a: (b) => ascii(b, 4, 8) === 'ftyp',
};

/** The file's extension in lower case ('' when there is none). */
export const extensionOf = (name: string) => {
  const dot = name.lastIndexOf('.');
  return dot < 0 ? '' : name.slice(dot + 1).toLowerCase();
};

/** True when the content starts like a file of this extension (unknown extensions: false). */
export function matchesSignature(extension: string, content: Buffer): boolean {
  const check = CHECKS[extension];
  return check ? content.length >= 12 && check(content) : false;
}
