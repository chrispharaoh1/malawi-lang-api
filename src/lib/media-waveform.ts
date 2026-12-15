import { execFile, spawn } from 'node:child_process';
import { env } from '../config/env.js';
import { logger } from './logger.js';

/*
 * Waveform peaks for the subtitle and transcript editors, made by the analyse-media job with
 * ffmpeg (FFMPEG_PATH, or "ffmpeg" on the PATH). The audio is decoded to 8 kHz mono 16-bit
 * PCM and read as a stream (never held whole in memory). Every slice of SAMPLES_PER_PIXEL
 * samples gives one min/max pair, scaled to 8 bits (-128..127).
 *
 * The stored file is the JSON format of BBC audiowaveform (version 2), which waveform
 * libraries such as peaks.js and wavesurfer.js read directly, plus duration_ms and
 * samples_per_second for convenience:
 *   { version: 2, channels: 1, sample_rate: 8000, samples_per_pixel: 80, bits: 8,
 *     length: <pairs>, samples_per_second: 100, duration_ms, data: [min0, max0, min1, ...] }
 * One hour of audio is 360,000 pairs (about 2.5 MB of JSON).
 */

/** The sample rate ffmpeg decodes to. */
export const WAVEFORM_DECODE_RATE = 8000;
/** Min/max pairs per second of audio (100: one pair per 10 ms). */
export const WAVEFORM_PAIRS_PER_SECOND = 100;
const SAMPLES_PER_PIXEL = WAVEFORM_DECODE_RATE / WAVEFORM_PAIRS_PER_SECOND;
const TIMEOUT_MS = 20 * 60 * 1000;

export interface WaveformFile {
  version: 2;
  channels: 1;
  sample_rate: number;
  samples_per_pixel: number;
  bits: 8;
  length: number;
  samples_per_second: number;
  duration_ms: number;
  data: number[];
}

export interface WaveformGenerator {
  available(): Promise<boolean>;
  /** `source` is a local path or an http(s) URL. Rejects when the media cannot be decoded. */
  generate(source: string): Promise<WaveformFile>;
}

const binary = () => env.FFMPEG_PATH ?? 'ffmpeg';
/** 16-bit sample to 8 bits, rounding toward zero (-32768..32767 -> -128..127). */
const to8 = (value: number) => Math.trunc(value / 256);

let available: boolean | null = null;

export const ffmpegWaveformGenerator: WaveformGenerator = {
  async available() {
    if (available !== null) return available;
    available = await new Promise<boolean>((resolve) => {
      execFile(binary(), ['-version'], { timeout: 15_000 }, (err) => resolve(!err));
    });
    if (!available) {
      logger.warn({ event: 'media.ffmpeg_missing' }, 'ffmpeg was not found: no waveform peaks');
    }
    return available;
  },

  generate(source) {
    return new Promise((resolve, reject) => {
      const child = spawn(
        binary(),
        [
          '-hide_banner',
          '-loglevel',
          'error',
          '-i',
          source,
          '-vn',
          '-ac',
          '1',
          '-ar',
          String(WAVEFORM_DECODE_RATE),
          '-f',
          's16le',
          'pipe:1',
        ],
        { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
      );
      const timer = setTimeout(() => child.kill('SIGKILL'), TIMEOUT_MS);
      const data: number[] = [];
      let min = 0;
      let max = 0;
      let inSlice = 0;
      let samples = 0;
      let carry: Buffer | null = null;
      let stderr = '';

      child.stdout.on('data', (chunk: Buffer) => {
        const bytes = carry ? Buffer.concat([carry, chunk]) : chunk;
        const usable = bytes.length - (bytes.length % 2);
        for (let i = 0; i < usable; i += 2) {
          const value = bytes.readInt16LE(i);
          if (inSlice === 0) {
            min = value;
            max = value;
          } else if (value < min) {
            min = value;
          } else if (value > max) {
            max = value;
          }
          inSlice += 1;
          samples += 1;
          if (inSlice === SAMPLES_PER_PIXEL) {
            data.push(to8(min), to8(max));
            inSlice = 0;
          }
        }
        carry = usable < bytes.length ? bytes.subarray(usable) : null;
      });
      child.stderr.on('data', (chunk: Buffer) => {
        if (stderr.length < 2000) stderr += chunk.toString('utf8');
      });
      child.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (code !== 0) {
          reject(new Error(`ffmpeg exited with code ${code}: ${stderr.slice(0, 300)}`));
          return;
        }
        if (inSlice > 0) data.push(to8(min), to8(max));
        resolve(waveformFile(data, samples));
      });
    });
  },
};

/** The stored document for `data` (min/max pairs) made from `samples` decoded samples. */
export function waveformFile(data: number[], samples: number): WaveformFile {
  return {
    version: 2,
    channels: 1,
    sample_rate: WAVEFORM_DECODE_RATE,
    samples_per_pixel: SAMPLES_PER_PIXEL,
    bits: 8,
    length: data.length / 2,
    samples_per_second: WAVEFORM_PAIRS_PER_SECOND,
    duration_ms: Math.round((samples / WAVEFORM_DECODE_RATE) * 1000),
    data,
  };
}

let generator: WaveformGenerator = ffmpegWaveformGenerator;

export const waveformGenerator = (): WaveformGenerator => generator;

/** Tests: replace the generator (null puts ffmpeg back). */
export function setWaveformGeneratorForTests(replacement: WaveformGenerator | null): void {
  generator = replacement ?? ffmpegWaveformGenerator;
}

/** Where a file's peaks are stored (derived data, never public). */
export const waveformKey = (fileId: string) => `waveforms/${fileId}/peaks-v2.json`;
