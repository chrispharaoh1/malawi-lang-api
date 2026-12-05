import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { env } from '../config/env.js';
import { ffprobe, ffprobeBinary } from './media-probe.js';

/** One second of 8 kHz mono 16-bit silence as a WAV file. */
function silentWav(seconds = 1): Buffer {
  const rate = 8000;
  const data = Buffer.alloc(rate * 2 * seconds);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

describe('ffprobe location', () => {
  it('uses FFPROBE_PATH, else the ffprobe next to FFMPEG_PATH, else the PATH', () => {
    expect(ffprobeBinary({ FFPROBE_PATH: '/opt/x/ffprobe', FFMPEG_PATH: '/usr/bin/ffmpeg' })).toBe(
      '/opt/x/ffprobe',
    );
    expect(ffprobeBinary({ FFMPEG_PATH: join('C:', 'ffmpeg', 'bin', 'ffmpeg.exe') })).toBe(
      join('C:', 'ffmpeg', 'bin', 'ffprobe.exe'),
    );
    expect(ffprobeBinary({ FFMPEG_PATH: join('/usr', 'local', 'bin', 'ffmpeg') })).toBe(
      join('/usr', 'local', 'bin', 'ffprobe'),
    );
    expect(ffprobeBinary({})).toBe('ffprobe');
  });

  // Runs where FFmpeg is configured (FFMPEG_PATH or FFPROBE_PATH), as on this project's
  // Windows machine; skipped elsewhere.
  it.skipIf(!env.FFMPEG_PATH && !env.FFPROBE_PATH)(
    'measures a real file with the configured ffprobe',
    async () => {
      const dir = mkdtempSync(join(tmpdir(), 'probe-'));
      const file = join(dir, 'two-seconds.wav');
      writeFileSync(file, silentWav(2));
      const info = await ffprobe.probe(file);
      expect(info?.hasAudio).toBe(true);
      expect(info?.durationSeconds).toBeCloseTo(2, 1);
    },
  );
});
