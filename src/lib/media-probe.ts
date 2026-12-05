import { execFile } from 'node:child_process';
import { basename, dirname, join } from 'node:path';
import { env } from '../config/env.js';
import { logger } from './logger.js';

/*
 * Reads duration, sample rate and channels with ffprobe (part of FFmpeg), if it is installed.
 * When it is not, probing is skipped and one warning is logged per process.
 * Which ffprobe: FFPROBE_PATH, else the ffprobe next to FFMPEG_PATH (as the waveform code uses
 * ffmpeg), else "ffprobe" on the PATH.
 */

/** The ffprobe to run, from the media settings (exported for tests). */
export function ffprobeBinary(
  paths: { FFPROBE_PATH?: string; FFMPEG_PATH?: string } = env,
): string {
  if (paths.FFPROBE_PATH) return paths.FFPROBE_PATH;
  if (paths.FFMPEG_PATH) {
    const exe = /\.exe$/i.test(basename(paths.FFMPEG_PATH)) ? '.exe' : '';
    return join(dirname(paths.FFMPEG_PATH), `ffprobe${exe}`);
  }
  return 'ffprobe';
}

export interface MediaInfo {
  durationSeconds: number | null;
  sampleRateHz: number | null;
  channels: number | null;
  hasAudio: boolean;
  hasVideo: boolean;
}

export interface MediaProbe {
  /** null when ffprobe is not available. `source` is a local path or an http(s) URL. */
  probe(source: string): Promise<MediaInfo | null>;
}

function run(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      ffprobeBinary(),
      args,
      { timeout: 120_000, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout) => (err ? reject(new Error(err.message)) : resolve(stdout)),
    );
  });
}

let available: boolean | null = null;

async function ffprobeAvailable(): Promise<boolean> {
  if (available !== null) return available;
  try {
    await run(['-version']);
    available = true;
  } catch {
    available = false;
    logger.warn(
      { event: 'media.ffprobe_missing' },
      'ffprobe was not found (FFPROBE_PATH, FFMPEG_PATH or the PATH): durations are not measured',
    );
  }
  return available;
}

interface ProbeOutput {
  format?: { duration?: string };
  streams?: { codec_type?: string; sample_rate?: string; channels?: number; duration?: string }[];
}

const toNumber = (value: unknown): number | null => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
};

export const ffprobe: MediaProbe = {
  async probe(source) {
    if (!(await ffprobeAvailable())) return null;
    const output = await run([
      '-v',
      'error',
      '-print_format',
      'json',
      '-show_format',
      '-show_streams',
      source,
    ]);
    const parsed = JSON.parse(output) as ProbeOutput;
    const streams = parsed.streams ?? [];
    const audio = streams.find((s) => s.codec_type === 'audio');
    return {
      durationSeconds: toNumber(parsed.format?.duration) ?? toNumber(audio?.duration),
      sampleRateHz: toNumber(audio?.sample_rate),
      channels: toNumber(audio?.channels),
      hasAudio: Boolean(audio),
      hasVideo: streams.some((s) => s.codec_type === 'video'),
    };
  },
};

let override: MediaProbe | null = null;

/** Tests only. */
export function setMediaProbeForTests(probe: MediaProbe | null): void {
  override = probe;
}

export function mediaProbe(): MediaProbe {
  return override ?? ffprobe;
}
