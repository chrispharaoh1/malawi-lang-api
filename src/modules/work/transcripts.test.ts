import { execFileSync } from 'node:child_process';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { binaryParser } from '../../../tests/helpers/billing.js';
import { expectError } from '../../../tests/helpers/auth.js';
import { linguistWith } from '../../../tests/helpers/linguists.js';
import { newClient, type Client } from '../../../tests/helpers/projects.js';
import { auditCount, type SignedInUser } from '../../../tests/helpers/staff.js';
import {
  openTranscript,
  seg,
  setTaskStatus,
  workDelete,
  workGet,
  workOrder,
  workPatch,
  workPost,
  workPut,
} from '../../../tests/helpers/work.js';
import { prisma } from '../../lib/prisma.js';
import { storage } from '../../lib/storage.js';
import { submitChecks } from './transcript-checks.js';
import { styledText, toCsv, toSrt, toTxt } from './transcript-export.js';
import { ffmpegWaveform, setWaveformToolForTests } from './waveform.js';

let client: Client;
let linguist: SignedInUser;

beforeAll(async () => {
  [client, linguist] = await Promise.all([
    newClient(),
    linguistWith([{ service: 'transcription', language: 'ny' }]),
  ]);
});
afterEach(() => {
  setWaveformToolForTests(null);
});
afterAll(async () => {
  await prisma.$disconnect();
});

/** An in-progress transcribe task with its (new) transcript. */
async function editing(user: SignedInUser = linguist) {
  const order = await workOrder(client.id, user.id);
  await setTaskStatus(order.taskId, 'in_progress');
  const t = await openTranscript(user, order.taskId);
  return { ...order, tid: t.transcript.id, base: t.transcript.base_version, t };
}

const save = (tid: string, base: string, segments: object[], user = linguist) =>
  workPut(user, `/transcripts/${tid}/segments`, { base_version: base, segments });

const seqs = async (tid: string) =>
  (
    await prisma.transcript_segments.findMany({
      where: { transcript_id: tid },
      orderBy: { seq: 'asc' },
      select: { seq: true, text: true },
    })
  ).map((s) => `${s.seq}:${s.text}`);

describe('opening the transcript', () => {
  it('creates a draft (version 1, human) once, and shows it read-only before the task starts', async () => {
    const order = await workOrder(client.id, linguist.id);
    const first = await workGet(linguist, `/tasks/${order.taskId}/transcript`);
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body).toMatchObject({
      transcript: {
        version: 1,
        status: 'draft',
        origin: 'human',
        style: 'clean',
        word_count: 0,
        language: { code: 'ny' },
        file: { id: order.fileId, duration_ms: 600_000 },
      },
      editable: false,
      speakers: [],
      segments: [],
      // The editor opens with one call: the brief summary and a stream URL of the media.
      brief: { glossaries: expect.any(Array), style_guides: expect.any(Array) },
      media: { file_id: order.fileId, url: expect.any(String), expires_at: expect.any(String) },
    });
    expect(first.body.brief).toHaveProperty('instructions');
    const again = await workGet(linguist, `/tasks/${order.taskId}/transcript`);
    expect(again.body.transcript.id).toBe(first.body.transcript.id);
    expect(await prisma.transcripts.count({ where: { service_request_id: order.requestId } })).toBe(
      1,
    );

    expectError(
      await save(
        first.body.transcript.id as string,
        first.body.transcript.base_version as string,
        [],
      ),
      409,
      'TASK_NOT_EDITABLE',
    );
    expectError(
      await workPost(linguist, `/transcripts/${first.body.transcript.id as string}/speakers`, {
        label: 'S1',
      }),
      409,
      'TASK_NOT_EDITABLE',
    );
  });

  it('uses verbatim when the order asked for it', async () => {
    const order = await workOrder(client.id, linguist.id);
    await prisma.service_requests.update({
      where: { id: order.requestId },
      data: { options: { verbatim: true } },
    });
    expect((await openTranscript(linguist, order.taskId)).transcript.style).toBe('verbatim');
  });
});

describe('bulk save (auto-save)', () => {
  it('inserts, updates, reorders and deletes in one save, keeping seq 1..n', async () => {
    const e = await editing();
    const first = await save(e.tid, e.base, [
      seg(0, 1000, 'Moni nonse'),
      seg(1000, 2500, 'Muli bwanji lero'),
      seg(2500, 4000, 'Ndili bwino'),
    ]);
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body.saved).toMatchObject({
      updated: 0,
      inserted: 3,
      deleted: 0,
      removed_ids: [],
    });
    expect(first.body.saved.inserted_ids).toEqual(rowIds(first.body.segments));
    expect(first.body.transcript.word_count).toBe(7);
    const [a, b, c] = first.body.segments as { id: string; edited_by: string }[];
    expect(a.edited_by).toBe(linguist.id);
    expect(first.body.transcript.base_version).not.toBe(e.base);

    // Drop b, change c, keep a, add one at the start: all through seq.
    const second = await save(e.tid, first.body.transcript.base_version as string, [
      { ...seg(2500, 4000, 'Ndili bwino, zikomo'), id: c.id, seq: 3 },
      { ...seg(0, 1000, 'Moni nonse'), id: a.id, seq: 2 },
      { ...seg(0, 0 + 1, 'x'), seq: 1, start_ms: 0, end_ms: 1 },
    ]);
    // The new first segment overlaps "Moni nonse" by 1 ms only: within the 50 ms tolerance.
    expect(second.status, JSON.stringify(second.body)).toBe(200);
    expect(second.body.saved).toEqual({
      updated: 1,
      inserted: 1,
      deleted: 1,
      inserted_ids: [second.body.segments[0].id],
      removed_ids: [b.id],
    });
    // Ids stay stable: the segments sent back with their id keep it (line comments point at them).
    expect(rowIds(second.body.segments).slice(1)).toEqual([a.id, c.id]);
    expect(await seqs(e.tid)).toEqual(['1:x', '2:Moni nonse', '3:Ndili bwino, zikomo']);
    expect(rowIds(second.body.segments)).not.toContain(b.id);
    expect(second.body.transcript.word_count).toBe(6);
  });

  it('refuses a stale base_version with 409 VERSION_CONFLICT and the current state', async () => {
    const e = await editing();
    const ok = await save(e.tid, e.base, [seg(0, 1000, 'Moni')]);
    expect(ok.status).toBe(200);
    // A second tab still holds the old base_version.
    const stale = expectError(
      await save(e.tid, e.base, [seg(0, 1000, 'Overwrite')]),
      409,
      'VERSION_CONFLICT',
    );
    const current = (
      stale.details as {
        current: { segments: { text: string }[]; transcript: { base_version: string } };
      }
    ).current;
    expect(current.segments.map((s) => s.text)).toEqual(['Moni']);
    expect(current.transcript.base_version).toBe(ok.body.transcript.base_version);
    expect(await seqs(e.tid)).toEqual(['1:Moni']);
    // The base_version from the conflict works.
    expect(
      (await save(e.tid, current.transcript.base_version, [seg(0, 900, 'Moni!')])).status,
    ).toBe(200);
  });

  it('rejects overlaps, unknown speakers and segments, and bad bodies', async () => {
    const e = await editing();
    const overlap = expectError(
      await save(e.tid, e.base, [seg(0, 2000, 'a'), seg(1900, 3000, 'b'), seg(2950, 4000, 'c')]),
      422,
      'INVALID_SEGMENTS',
    );
    expect(overlap.details).toEqual({
      issues: [expect.objectContaining({ code: 'OVERLAP', seq: 2 })],
    });
    const otherT = await editing(
      await linguistWith([{ service: 'transcription', language: 'ny' }]),
    );
    const foreignSpeaker = await prisma.transcript_speakers.create({
      data: { transcript_id: otherT.tid, label: 'X' },
    });
    const foreignSegment = await prisma.transcript_segments.create({
      data: { transcript_id: otherT.tid, seq: 1, start_ms: 0, end_ms: 10, text: 'theirs' },
    });
    const unknown = expectError(
      await save(e.tid, e.base, [
        seg(0, 1000, 'a', { speaker_id: foreignSpeaker.id }),
        { ...seg(1000, 2000, 'b'), id: foreignSegment.id },
      ]),
      422,
      'INVALID_SEGMENTS',
    );
    expect(
      (unknown.details as { issues: { code: string }[] }).issues.map((i) => i.code).sort(),
    ).toEqual(['UNKNOWN_SEGMENT', 'UNKNOWN_SPEAKER']);
    expect(
      (await prisma.transcript_segments.findUniqueOrThrow({ where: { id: foreignSegment.id } }))
        .text,
    ).toBe('theirs');

    for (const segments of [
      [seg(1000, 1000, 'zero length')],
      [seg(2000, 1000, 'backwards')],
      [seg(0, 1000, 'x'.repeat(5001))],
      [
        { ...seg(0, 1000, 'a'), seq: 1 },
        { ...seg(1000, 2000, 'b'), seq: 1 },
      ],
      [{ ...seg(0, 1000, 'a'), seq: 1 }, seg(1000, 2000, 'b')],
      [{ ...seg(0, 1000, 'a'), confidence: 0.9 }],
      [seg(-1, 1000, 'negative')],
    ]) {
      expectError(await save(e.tid, e.base, segments), 400, 'VALIDATION_ERROR');
    }
    expectError(
      await workPut(linguist, `/transcripts/${e.tid}/segments`, { segments: [] }),
      400,
      'VALIDATION_ERROR',
    );
    expect(await seqs(e.tid)).toEqual([]);
  });
});

describe('single segment edits', () => {
  it('inserts, edits and deletes while keeping seq contiguous', async () => {
    const e = await editing();
    const saved = await save(e.tid, e.base, [
      seg(0, 1000, 'one'),
      seg(2000, 3000, 'three'),
      seg(3000, 4000, 'four'),
    ]);
    const ids = rowIds(saved.body.segments);

    const inserted = await workPost(linguist, `/transcripts/${e.tid}/segments`, {
      seq: 2,
      ...seg(1000, 2000, 'two'),
    });
    expect(inserted.status, JSON.stringify(inserted.body)).toBe(201);
    expect(inserted.body.segment).toMatchObject({ seq: 2, text: 'two', edited_by: linguist.id });
    expect(await seqs(e.tid)).toEqual(['1:one', '2:two', '3:three', '4:four']);

    const appended = await workPost(
      linguist,
      `/transcripts/${e.tid}/segments`,
      seg(4000, 5000, 'five'),
    );
    expect(appended.body.segment.seq).toBe(5);
    expectError(
      await workPost(linguist, `/transcripts/${e.tid}/segments`, {
        seq: 2,
        ...seg(500, 1500, 'clash'),
      }),
      422,
      'INVALID_SEGMENTS',
    );

    const patched = await workPatch(linguist, `/transcripts/${e.tid}/segments/${ids[1]}`, {
      text: 'three [unclear]',
      is_unclear: true,
    });
    expect(patched.status, JSON.stringify(patched.body)).toBe(200);
    expect(patched.body.transcript.word_count).toBe(6);
    expectError(
      await workPatch(linguist, `/transcripts/${e.tid}/segments/${ids[1]}`, { start_ms: 500 }),
      422,
      'INVALID_SEGMENTS',
    );
    expectError(
      await workPatch(linguist, `/transcripts/${e.tid}/segments/${ids[1]}`, { end_ms: 1500 }),
      400,
      'VALIDATION_ERROR',
    );
    expectError(
      await workPatch(linguist, `/transcripts/${e.tid}/segments/${ids[1]}`, {}),
      400,
      'VALIDATION_ERROR',
    );

    const deleted = await workDelete(linguist, `/transcripts/${e.tid}/segments/${ids[0]}`);
    expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);
    expect(await seqs(e.tid)).toEqual(['1:two', '2:three [unclear]', '3:four', '4:five']);
    expectError(
      await workDelete(linguist, `/transcripts/${e.tid}/segments/${ids[0]}`),
      404,
      'NOT_FOUND',
    );
  });
});

describe('speakers', () => {
  it('adds and renames speakers; labels are unique; there is no delete', async () => {
    const e = await editing();
    const s1 = await workPost(linguist, `/transcripts/${e.tid}/speakers`, {
      label: 'S1',
      name: 'Interviewer',
      gender: 'female',
    });
    expect(s1.status, JSON.stringify(s1.body)).toBe(201);
    expectError(
      await workPost(linguist, `/transcripts/${e.tid}/speakers`, { label: 's1' }),
      409,
      'SPEAKER_LABEL_EXISTS',
    );
    const s2 = await workPost(linguist, `/transcripts/${e.tid}/speakers`, { label: 'S2' });
    const renamed = await workPatch(
      linguist,
      `/transcripts/${e.tid}/speakers/${s2.body.id as string}`,
      {
        name: 'Chief Kalonga',
        age_range: 'older',
      },
    );
    expect(renamed.body).toMatchObject({ label: 'S2', name: 'Chief Kalonga', age_range: 'older' });
    expectError(
      await workPatch(linguist, `/transcripts/${e.tid}/speakers/${s2.body.id as string}`, {
        label: 'S1',
      }),
      409,
      'SPEAKER_LABEL_EXISTS',
    );
    expectError(
      await workPost(linguist, `/transcripts/${e.tid}/speakers`, { label: 'S3', gender: 'robot' }),
      400,
      'VALIDATION_ERROR',
    );
    const list = await workGet(linguist, `/transcripts/${e.tid}/speakers`);
    expect((list.body.results as { label: string }[]).map((s) => s.label)).toEqual(['S1', 'S2']);
    expect(
      (await workDelete(linguist, `/transcripts/${e.tid}/speakers/${s2.body.id as string}`)).status,
    ).toBe(404);
  });
});

describe('export', () => {
  it('exports TXT, SRT, CSV and DOCX, clean or verbatim, and audits each download', async () => {
    const e = await editing();
    const speaker = await workPost(linguist, `/transcripts/${e.tid}/speakers`, {
      label: 'S1',
      name: 'Grace',
    });
    await save(e.tid, e.base, [
      seg(0, 1500, 'Um, moni nonse [unclear] lero', {
        speaker_id: speaker.body.id as string,
        is_unclear: true,
      }),
      seg(1500, 3_723_004, '=SUM(A1) "quoted", uh yes'),
    ]);
    const get = (q: string) => workGet(linguist, `/transcripts/${e.tid}/export?${q}`);

    const srt = await get('format=srt');
    expect(srt.status).toBe(200);
    expect(srt.headers['content-type']).toContain('application/x-subrip');
    expect(srt.headers['content-disposition']).toMatch(
      /^attachment; filename="?REQ-[\w-]+-transcript-v1-clean\.srt"?$/,
    );
    expect(srt.text).toBe(
      '1\n00:00:00,000 --> 00:00:01,500\nMoni nonse lero\n\n' +
        '2\n00:00:01,500 --> 01:02:03,004\n=SUM(A1) "quoted", yes\n',
    );

    const verbatim = await get('format=txt&style=verbatim');
    expect(verbatim.text).toContain('[00:00:00] Grace: Um, moni nonse [unclear] lero');
    expect((await get('format=txt')).text).toContain('[00:00:00] Grace: Moni nonse lero');

    const csv = await get('format=csv');
    expect(csv.headers['content-type']).toContain('text/csv');
    expect(csv.text.charCodeAt(0)).toBe(0xfeff);
    expect(csv.text).toContain(
      `"2","00:00:01.500","01:02:03.004","1500","3723004","","'=SUM(A1) ""quoted"", yes"`,
    );

    const docx = await get('format=docx').buffer(true).parse(binaryParser);
    expect(docx.status).toBe(200);
    expect(docx.headers['content-type']).toContain('wordprocessingml');
    expect((docx.body as Buffer).subarray(0, 2).toString()).toBe('PK');

    expect(await auditCount(e.tid, 'transcript.export')).toBe(5);
    for (const q of ['format=pdf', '', 'format=txt&style=fancy', 'format=txt&extra=1']) {
      expectError(await get(q), 400, 'VALIDATION_ERROR');
    }
  });

  it('clean style removes fillers and markers but keeps real words', () => {
    expect(styledText('Um, uh, ndikufuna erm madzi [unclear].', 'clean')).toBe('Ndikufuna madzi.');
    expect(styledText('Umbrella and errand, hmmm', 'clean')).toBe('Umbrella and errand, hmmm');
    expect(styledText('Eee, zikomo', 'clean')).toBe('Zikomo');
    expect(styledText('Um, uh', 'clean')).toBe('');
    const input = {
      title: 'T',
      language: 'Chichewa',
      style: 'clean' as const,
      segments: [{ seq: 1, start_ms: 0, end_ms: 10, text: 'Um', speaker: null }],
    };
    expect(toSrt(input)).toBe('\n');
    expect(toTxt(input)).toBe('T\n\n\n');
    expect(toCsv(input).split('\r\n')).toHaveLength(2);
  });
});

describe('waveform', () => {
  it('answers 503 WAVEFORM_UNAVAILABLE without ffmpeg', async () => {
    const e = await editing();
    setWaveformToolForTests({
      available: () => Promise.resolve(false),
      peaks: () => Promise.reject(new Error('not called')),
    });
    const res = expectError(
      await workGet(linguist, `/transcripts/${e.tid}/waveform`),
      503,
      'WAVEFORM_UNAVAILABLE',
    );
    expect(res.message).toContain('ffmpeg');
  });

  it('computes peaks once and then serves them from the storage cache', async () => {
    const e = await editing();
    const file = await prisma.files.findUniqueOrThrow({ where: { id: e.fileId } });
    await storage().putObject(file.storage_key, Buffer.from('fake audio'), 'audio/mpeg');
    let calls = 0;
    setWaveformToolForTests({
      available: () => Promise.resolve(true),
      peaks: () => {
        calls += 1;
        return Promise.resolve({ peaks_per_second: 25, duration_ms: 80, peaks: [0.1, 0.5] });
      },
    });
    const first = await workGet(linguist, `/transcripts/${e.tid}/waveform`);
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body).toMatchObject({ peaks: [0.1, 0.5], cached: false, file_id: e.fileId });
    const second = await workGet(linguist, `/transcripts/${e.tid}/waveform`);
    expect(second.body).toMatchObject({ peaks: [0.1, 0.5], cached: true });
    expect(calls).toBe(1);
    await storage().deleteObject(`waveforms/${e.fileId}.json`);
  });

  const hasFfmpeg = (() => {
    try {
      execFileSync(process.env.FFMPEG_PATH ?? 'ffmpeg', ['-version'], { stdio: 'ignore' });
      return true;
    } catch {
      return false;
    }
  })();

  it.runIf(hasFfmpeg)('reads real audio with ffmpeg (runs when ffmpeg is installed)', async () => {
    const e = await editing();
    const file = await prisma.files.findUniqueOrThrow({ where: { id: e.fileId } });
    await storage().putObject(file.storage_key, wav(2, 8000), 'audio/wav');
    const res = await workGet(linguist, `/transcripts/${e.tid}/waveform`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.peaks_per_second).toBe(25);
    expect(res.body.duration_ms).toBeGreaterThan(1900);
    expect(res.body.peaks.length).toBeGreaterThanOrEqual(49);
    // A loud first second, then silence.
    expect(res.body.peaks[5]).toBeGreaterThan(0.4);
    expect(res.body.peaks[40]).toBe(0);
    await storage().deleteObject(`waveforms/${e.fileId}.json`);
    expect(await ffmpegWaveform.available()).toBe(true);
  });
});

describe('submit checks (unit)', () => {
  it('reports warnings by default, and errors only for rules in block_submit', () => {
    const s = (seq: number, start: number, end: number, text: string, extra = {}) => ({
      seq,
      start_ms: start,
      end_ms: end,
      text,
      speaker_id: 'a',
      is_unclear: false,
      ...extra,
    });
    expect(submitChecks({ segments: [], speakerCount: 0, durationMs: null }).errors).toEqual([
      expect.objectContaining({ code: 'NO_SEGMENTS' }),
    ]);
    const input = {
      segments: [
        s(1, 0, 1000, 'ok'),
        s(2, 900, 2000, 'overlap'),
        s(3, 2000, 3000, 'ok', { speaker_id: null }),
      ],
      speakerCount: 2,
      durationMs: 10_000,
    };
    // Since B7: every problem is a warning by default.
    const result = submitChecks(input);
    expect(result.errors).toEqual([]);
    expect(result.warnings.map((e) => e.code).sort()).toEqual([
      'LOW_COVERAGE',
      'MISSING_SPEAKER',
      'OVERLAP',
    ]);
    expect(result.warnings.find((w) => w.code === 'OVERLAP')).toMatchObject({
      seq: 2,
      limit: 50,
      value: 100,
    });
    // Rules listed in quality.checks.block_submit block.
    const strict = submitChecks(input, new Set(['MISSING_SPEAKER', 'OVERLAP']));
    expect(strict.errors.map((e) => e.code).sort()).toEqual(['MISSING_SPEAKER', 'OVERLAP']);
    expect(strict.warnings).toEqual([expect.objectContaining({ code: 'LOW_COVERAGE' })]);
    // Unknown duration: no media checks.
    expect(
      submitChecks({ segments: [s(1, 0, 99_999_999, 'long')], speakerCount: 1, durationMs: null }),
    ).toEqual({ errors: [], warnings: [] });
  });
});

const rowIds = (rows: unknown) => (rows as { id: string }[]).map((r) => r.id);

/** A mono 16-bit WAV: one loud second (440 Hz tone) followed by silence. */
function wav(seconds: number, rate: number): Buffer {
  const samples = seconds * rate;
  const data = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i += 1) {
    const value = i < rate ? Math.round(Math.sin((2 * Math.PI * 440 * i) / rate) * 20000) : 0;
    data.writeInt16LE(value, i * 2);
  }
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}
