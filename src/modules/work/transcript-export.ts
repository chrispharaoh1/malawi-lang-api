import { Document, Packer, Paragraph, TextRun } from 'docx';
import { CLEAN_FILLERS, CLEAN_MARKERS } from '../../config/transcripts.js';

/*
 * Transcript exports: TXT, SRT, CSV (no packages) and DOCX (docx package). Pure functions;
 * the service loads the transcript and sends the result.
 */

export const EXPORT_FORMATS = ['txt', 'srt', 'csv', 'docx'] as const;
export type ExportFormat = (typeof EXPORT_FORMATS)[number];
export type TranscriptStyle = 'clean' | 'verbatim';

export interface ExportSegment {
  seq: number;
  start_ms: number;
  end_ms: number;
  text: string;
  speaker: string | null;
}

export interface ExportInput {
  title: string;
  language: string;
  style: TranscriptStyle;
  segments: readonly ExportSegment[];
  /** TXT and DOCX: start time before each segment (default true). SRT and CSV always have times. */
  timestamps?: boolean;
}

export const CONTENT_TYPES: Record<ExportFormat, string> = {
  txt: 'text/plain; charset=utf-8',
  srt: 'application/x-subrip; charset=utf-8',
  csv: 'text/csv; charset=utf-8',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
};

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const fillerPattern = new RegExp(
  `(^|[\\s(])(?:${CLEAN_FILLERS.map(escapeRegex).join('|')})(?=$|[\\s,.;:!?)])[,;]?`,
  'giu',
);
const markerPattern = new RegExp(CLEAN_MARKERS.map(escapeRegex).join('|'), 'gi');

/** Clean style: no fillers or unclear markers, tidy spaces. Verbatim: unchanged. */
export function styledText(text: string, style: TranscriptStyle): string {
  if (style === 'verbatim') return text;
  let out = text.replace(markerPattern, ' ');
  // Run twice: "um, uh, yes" has fillers next to each other.
  out = out.replace(fillerPattern, '$1').replace(fillerPattern, '$1');
  out = out
    .replace(/\s+([,.;:!?])/g, '$1')
    .replace(/^[\s,;]+/, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
  return out ? out.charAt(0).toUpperCase() + out.slice(1) : out;
}

/** The segments as exported: styled, and without any that become empty. */
function prepare(input: ExportInput): ExportSegment[] {
  return input.segments
    .map((s) => ({ ...s, text: styledText(s.text, input.style) }))
    .filter((s) => s.text !== '');
}

const pad = (n: number, width = 2) => String(n).padStart(width, '0');

/** 3723004 -> "01:02:03" (or "01:02:03,004" / "01:02:03.004" with milliseconds). */
export function timecode(ms: number, millis?: ',' | '.'): string {
  const total = Math.max(0, Math.round(ms));
  const h = Math.floor(total / 3_600_000);
  const m = Math.floor((total % 3_600_000) / 60_000);
  const s = Math.floor((total % 60_000) / 1000);
  const base = `${pad(h)}:${pad(m)}:${pad(s)}`;
  return millis ? `${base}${millis}${pad(total % 1000, 3)}` : base;
}

export function toTxt(input: ExportInput): string {
  const lines = prepare(input).map(
    (s) =>
      `${input.timestamps === false ? '' : `[${timecode(s.start_ms)}] `}${s.speaker ? `${s.speaker}: ` : ''}${s.text}`,
  );
  return `${input.title}\n\n${lines.join('\n\n')}\n`;
}

export function toSrt(input: ExportInput): string {
  return (
    prepare(input)
      .map(
        (s, i) =>
          `${i + 1}\n${timecode(s.start_ms, ',')} --> ${timecode(s.end_ms, ',')}\n${s.text}`,
      )
      .join('\n\n') + '\n'
  );
}

/** One CSV field: quoted, and a leading = + - @ neutralised so spreadsheets do not run it. */
function csvField(value: string | number): string {
  let text = String(value);
  if (typeof value === 'string' && /^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
}

export function toCsv(input: ExportInput): string {
  const header = ['seq', 'start', 'end', 'start_ms', 'end_ms', 'speaker', 'text'];
  const rows = prepare(input).map((s) =>
    [
      s.seq,
      timecode(s.start_ms, '.'),
      timecode(s.end_ms, '.'),
      s.start_ms,
      s.end_ms,
      s.speaker ?? '',
      s.text,
    ]
      .map(csvField)
      .join(','),
  );
  // The byte order mark makes Excel read the file as UTF-8.
  return `\uFEFF${[header.join(','), ...rows].join('\r\n')}\r\n`;
}

export async function toDocx(input: ExportInput): Promise<Buffer> {
  const segments = prepare(input).map(
    (s) =>
      new Paragraph({
        spacing: { after: 160 },
        children: [
          ...(input.timestamps === false
            ? []
            : [new TextRun({ text: `[${timecode(s.start_ms)}] `, color: '666666' })]),
          ...(s.speaker ? [new TextRun({ text: `${s.speaker}: `, bold: true })] : []),
          new TextRun(s.text),
        ],
      }),
  );
  const doc = new Document({
    creator: 'Malawi Language and Media Services',
    title: input.title,
    sections: [
      {
        children: [
          new Paragraph({ children: [new TextRun({ text: input.title, bold: true, size: 32 })] }),
          new Paragraph({
            spacing: { after: 240 },
            children: [
              new TextRun({
                text: `Language: ${input.language} · Style: ${input.style}`,
                color: '666666',
              }),
            ],
          }),
          ...segments,
        ],
      },
    ],
  });
  return Packer.toBuffer(doc);
}

export async function renderExport(format: ExportFormat, input: ExportInput): Promise<Buffer> {
  switch (format) {
    case 'txt':
      return Buffer.from(toTxt(input), 'utf8');
    case 'srt':
      return Buffer.from(toSrt(input), 'utf8');
    case 'csv':
      return Buffer.from(toCsv(input), 'utf8');
    case 'docx':
      return toDocx(input);
  }
}
