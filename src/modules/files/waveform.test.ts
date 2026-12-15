import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createProject, createStoredFile, fetchObject } from '../../../tests/helpers/files.js';
import { newClient, type Client } from '../../../tests/helpers/projects.js';
import { app } from '../../app.js';
import { setMediaProbeForTests } from '../../lib/media-probe.js';
import {
  ffmpegWaveformGenerator,
  setWaveformGeneratorForTests,
  waveformFile,
  type WaveformFile,
} from '../../lib/media-waveform.js';
import { prisma } from '../../lib/prisma.js';
import { analyseFile } from '../../services/file-processing.service.js';

/*
 * GET /files/{id}/waveform and the peaks the analyse-media job stores (Prompt B4).
 * Peaks file: BBC audiowaveform JSON v2, 8-bit min/max pairs, 100 pairs per second.
 */

const api = request(app);
let owner: Client;
let stranger: Client;

/** Two seconds of a 440 Hz tone at half volume, 8 kHz mono 16-bit PCM WAV. */
function toneWav(seconds = 2, rate = 8000): Buffer {
  const data = Buffer.alloc(rate * 2 * seconds);
  for (let i = 0; i < rate * seconds; i += 1) {
    data.writeInt16LE(Math.round(16000 * Math.sin((2 * Math.PI * 440 * i) / rate)), i * 2);
  }
  const h = Buffer.alloc(44);
  h.write('RIFF', 0);
  h.writeUInt32LE(36 + data.length, 4);
  h.write('WAVEfmt ', 8);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write('data', 36);
  h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}

/** A fake generator: 1 second, 100 pairs of -64/64. */
const fakePeaks = (): WaveformFile =>
  waveformFile(
    Array.from({ length: 200 }, (_, i) => (i % 2 ? 64 : -64)),
    8000,
  );

beforeAll(async () => {
  [owner, stranger] = await Promise.all([newClient(), newClient()]);
  setMediaProbeForTests({ probe: () => Promise.resolve(null) });
});
afterEach(() => setWaveformGeneratorForTests(null));
afterAll(async () => {
  setMediaProbeForTests(null);
  await prisma.$disconnect();
});

const getWaveform = (user: Client, fileId: string) =>
  api.get(`/api/v1/files/${fileId}/waveform`).set(user.auth);

async function mediaFile() {
  const project = await createProject(owner.id);
  return createStoredFile({ projectId: project.id, uploadedBy: owner.id, content: 'audio' });
}

describe('GET /files/{id}/waveform', () => {
  it('is pending until analysed, then ready with a signed link to the peaks', async () => {
    const file = await mediaFile();
    const pending = await getWaveform(owner, file.id);
    expect(pending.status).toBe(200);
    expect(pending.body).toEqual({
      file_id: file.id,
      status: 'pending',
      reason: 'processing',
      waveform: null,
    });

    setWaveformGeneratorForTests({
      available: () => Promise.resolve(true),
      generate: () => Promise.resolve(fakePeaks()),
    });
    expect(await analyseFile(file.id)).toBe('analysed');
    const ready = await getWaveform(owner, file.id);
    expect(ready.status).toBe(200);
    expect(ready.body).toMatchObject({
      file_id: file.id,
      status: 'ready',
      reason: null,
      waveform: {
        format: 'audiowaveform-json-v2',
        channels: 1,
        bits: 8,
        sample_rate: 8000,
        samples_per_pixel: 80,
        samples_per_second: 100,
        length: 100,
        duration_ms: 1000,
      },
    });
    const peaks = await fetchObject(ready.body.waveform.url);
    expect(peaks.status).toBe(200);
    const json = JSON.parse(peaks.text) as WaveformFile;
    expect(json).toMatchObject({ version: 2, channels: 1, bits: 8, length: 100 });
    expect(json.data).toHaveLength(200);
  });

  it('says unavailable, never an error: no ffmpeg, not media, undecodable', async () => {
    const noTool = await mediaFile();
    setWaveformGeneratorForTests({
      available: () => Promise.resolve(false),
      generate: () => Promise.reject(new Error('not called')),
    });
    await analyseFile(noTool.id);
    expect((await getWaveform(owner, noTool.id)).body).toMatchObject({
      status: 'unavailable',
      reason: 'ffmpeg_missing',
    });

    const broken = await mediaFile();
    setWaveformGeneratorForTests({
      available: () => Promise.resolve(true),
      generate: () => Promise.reject(new Error('ffmpeg exited with code 1')),
    });
    await analyseFile(broken.id);
    expect((await getWaveform(owner, broken.id)).body).toMatchObject({
      status: 'unavailable',
      reason: 'decode_failed',
    });

    const document = await mediaFile();
    await prisma.files.update({
      where: { id: document.id },
      data: { mime_type: 'application/pdf' },
    });
    expect((await getWaveform(owner, document.id)).body).toMatchObject({
      status: 'unavailable',
      reason: 'not_media',
    });

    const uploading = await mediaFile();
    await prisma.files.update({
      where: { id: uploading.id },
      data: { upload_status: 'uploading' },
    });
    expect((await getWaveform(owner, uploading.id)).body).toMatchObject({
      status: 'pending',
      reason: 'upload_incomplete',
    });
  });

  it('follows the access rules of the file: 404 for others, 401 signed out, 400 bad id', async () => {
    const file = await mediaFile();
    const other = await getWaveform(stranger, file.id);
    expect(other.status).toBe(404);
    expect(other.body.error.code).toBe('NOT_FOUND');
    expect((await api.get(`/api/v1/files/${file.id}/waveform`)).status).toBe(401);
    const bad = await getWaveform(owner, 'not-a-uuid');
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe('VALIDATION_ERROR');
  });
});

describe('ffmpeg peaks', () => {
  it('makes 100 min/max pairs per second of a tone', async () => {
    // Without ffmpeg installed there is nothing to decode with: the test does nothing.
    if (!(await ffmpegWaveformGenerator.available())) return;
    const dir = mkdtempSync(join(tmpdir(), 'waveform-'));
    try {
      const path = join(dir, 'tone.wav');
      writeFileSync(path, toneWav(2));
      const peaks = await ffmpegWaveformGenerator.generate(path);
      expect(peaks).toMatchObject({
        version: 2,
        channels: 1,
        sample_rate: 8000,
        samples_per_pixel: 80,
        bits: 8,
        samples_per_second: 100,
        duration_ms: 2000,
        length: 200,
      });
      expect(peaks.data).toHaveLength(400);
      const mins = peaks.data.filter((_, i) => i % 2 === 0);
      const maxes = peaks.data.filter((_, i) => i % 2 === 1);
      // 16000 / 256 = 62.5: every slice holds whole cycles of the tone.
      expect(Math.max(...maxes)).toBeGreaterThanOrEqual(60);
      expect(Math.min(...mins)).toBeLessThanOrEqual(-60);
      expect(peaks.data.every((v) => v >= -128 && v <= 127)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
