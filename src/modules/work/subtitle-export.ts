import { cueLines } from './subtitle-checks.js';
import { timecode } from './transcript-export.js';

/*
 * SRT and WebVTT files from cues. Text is written as typed (no HTML escaping that would
 * change it); only line endings are cleaned and blank lines inside a cue are removed,
 * because a blank line would end the cue in both formats.
 */

export const SUBTITLE_EXPORT_FORMATS = ['srt', 'vtt'] as const;
export type SubtitleExportFormat = (typeof SUBTITLE_EXPORT_FORMATS)[number];

export const SUBTITLE_CONTENT_TYPES: Record<SubtitleExportFormat, string> = {
  srt: 'application/x-subrip; charset=utf-8',
  vtt: 'text/vtt; charset=utf-8',
};

export interface ExportCue {
  start_ms: number;
  end_ms: number;
  text: string;
}

/** Cue text with clean line breaks and no empty lines; "-->" cannot appear in WebVTT text. */
function cueText(text: string, format: SubtitleExportFormat): string {
  const lines = cueLines(text).filter((l) => l !== '');
  const joined = lines.join('\n');
  return format === 'vtt' ? joined.replace(/-->/g, '->') : joined;
}

const usable = (cues: readonly ExportCue[], format: SubtitleExportFormat) =>
  cues.map((c) => ({ ...c, text: cueText(c.text, format) })).filter((c) => c.text !== '');

export function toSrtFile(cues: readonly ExportCue[]): string {
  return (
    usable(cues, 'srt')
      .map(
        (c, i) =>
          `${i + 1}\n${timecode(c.start_ms, ',')} --> ${timecode(c.end_ms, ',')}\n${c.text}`,
      )
      .join('\n\n') + '\n'
  );
}

export function toVttFile(cues: readonly ExportCue[]): string {
  const body = usable(cues, 'vtt')
    .map(
      (c, i) => `${i + 1}\n${timecode(c.start_ms, '.')} --> ${timecode(c.end_ms, '.')}\n${c.text}`,
    )
    .join('\n\n');
  return `WEBVTT\n\n${body}${body ? '\n' : ''}`;
}

export function renderSubtitles(format: SubtitleExportFormat, cues: readonly ExportCue[]): string {
  return format === 'srt' ? toSrtFile(cues) : toVttFile(cues);
}
