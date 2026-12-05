/*
 * Transcript editor rules (linguist workspace). Change here, not in the code that uses them.
 */

/** The marker a transcriber types for words they cannot make out. */
export const UNCLEAR_MARKER = '[unclear]';

/** Two segments may overlap by up to this much (ms) before it counts as an overlap. */
export const OVERLAP_TOLERANCE_MS = 50;

/** Longest text of one segment (characters). */
export const MAX_SEGMENT_TEXT = 5000;

/** Most segments in one bulk save (PUT .../segments). */
export const MAX_SEGMENTS_PER_SAVE = 2000;

/** Segments must cover at least this share of the media (when its duration is known). */
export const MIN_COVERAGE = 0.9;

/**
 * Fillers removed from a "clean" export (whole words, any case). English and common
 * Chichewa hesitation sounds; see docs/translations-todo.md for the Chichewa list to confirm.
 */
export const CLEAN_FILLERS: readonly string[] = [
  'um',
  'umm',
  'uh',
  'uhm',
  'er',
  'erm',
  'ah',
  'hmm',
  'mm',
  'eee',
  'eh',
];

/** Markers removed from a "clean" export (with the fillers). */
export const CLEAN_MARKERS: readonly string[] = [UNCLEAR_MARKER];

/** Task types that work on a transcript, and the services that have one. */
export const TRANSCRIPT_TASK_TYPES: readonly string[] = ['transcribe', 'proofread'];
export const TRANSCRIPT_SERVICES: readonly string[] = ['transcription', 'subtitling'];

/** Waveform peaks: values per second of audio, and the sample rate ffmpeg decodes to. */
export const WAVEFORM_PEAKS_PER_SECOND = 25;
export const WAVEFORM_SAMPLE_RATE = 8000;
