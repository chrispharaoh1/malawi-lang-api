import { execFile, spawn } from 'node:child_process';
import { env } from '../../config/env.js';
import { WAVEFORM_PEAKS_PER_SECOND, WAVEFORM_SAMPLE_RATE } from '../../config/transcripts.js';
import { logger } from '../../lib/logger.js';

/*
 * Waveform peaks with ffmpeg (FFMPEG_PATH, or "ffmpeg" on the PATH). The audio is decoded to
 * 8 kHz mono 16-bit PCM and read as a stream (never held whole in memory); each peak is the
 * loudest sample of its slice, from 0 to 1. Nothing is installed: without ffmpeg the API
 * answers 503 WAVEFORM_UNAVAILABLE.
 */

export interface WaveformPeaks {
  peaks_per_second: number;
  duration_ms: number;
  peaks: number[];
}

export interface WaveformTool {
  available(): Promise<boolean>;
  /** `source` is a local path or an http(s) URL. Rejects when the media cannot be decoded. */
  peaks(source: string): Promise<WaveformPeaks>;
}

const binary = () => env.FFMPEG_PATH ?? 'ffmpeg';
const SAMPLES_PER_PEAK = WAVEFORM_SAMPLE_RATE / WAVEFORM_PEAKS_PER_SECOND;
const TIMEOUT_MS = 10 * 60 * 1000;

let available: boolean | null = null;

export const ffmpegWaveform: WaveformTool = {
  async available() {
    if (available !== null) return available;
    available = await new Promise<boolean>((resolve) => {
      execFile(binary(), ['-version'], { timeout: 15_000 }, (err) => resolve(!err));
    });
    if (!available) {
      logger.warn({ event: 'media.ffmpeg_missing' }, 'ffmpeg was not found: waveforms are off');
    }
    return available;
  },

  peaks(source) {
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
          String(WAVEFORM_SAMPLE_RATE),
          '-f',
          's16le',
          'pipe:1',
        ],
        { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
      );
      const timer = setTimeout(() => child.kill('SIGKILL'), TIMEOUT_MS);
      const peaks: number[] = [];
      let current = 0;
      let inSlice = 0;
      let samples = 0;
      let carry: Buffer | null = null;
      let stderr = '';

      child.stdout.on('data', (chunk: Buffer) => {
        const data = carry ? Buffer.concat([carry, chunk]) : chunk;
        const usable = data.length - (data.length % 2);
        for (let i = 0; i < usable; i += 2) {
          const value = Math.abs(data.readInt16LE(i));
          if (value > current) current = value;
          inSlice += 1;
          samples += 1;
          if (inSlice === SAMPLES_PER_PEAK) {
            peaks.push(Math.round((current / 32768) * 1000) / 1000);
            current = 0;
            inSlice = 0;
          }
        }
        carry = usable < data.length ? data.subarray(usable) : null;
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
        if (inSlice > 0) peaks.push(Math.round((current / 32768) * 1000) / 1000);
        resolve({
          peaks_per_second: WAVEFORM_PEAKS_PER_SECOND,
          duration_ms: Math.round((samples / WAVEFORM_SAMPLE_RATE) * 1000),
          peaks,
        });
      });
    });
  },
};

let tool: WaveformTool = ffmpegWaveform;

export const waveformTool = (): WaveformTool => tool;

/** Tests: replace the tool (null puts ffmpeg back). */
export function setWaveformToolForTests(replacement: WaveformTool | null): void {
  tool = replacement ?? ffmpegWaveform;
}
