import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adminGet, staffWith } from '../../../tests/helpers/admin.js';
import { binaryParser } from '../../../tests/helpers/billing.js';
import { expectError } from '../../../tests/helpers/auth.js';
import { clearSetting, linguistWith, setSetting } from '../../../tests/helpers/linguists.js';
import { newClient, type Client } from '../../../tests/helpers/projects.js';
import { auditCount, type SignedInUser } from '../../../tests/helpers/staff.js';
import {
  cue,
  openSubtitles,
  setTaskStatus,
  subtitleOrder,
  workDelete,
  workGet,
  workOrder,
  workPatch,
  workPost,
  workPut,
} from '../../../tests/helpers/work.js';
import { prisma } from '../../lib/prisma.js';
import { charCount, checkTrack, readingSpeed } from './subtitle-checks.js';
import { toSrtFile, toVttFile } from './subtitle-export.js';

let client: Client;
let linguist: SignedInUser;

beforeAll(async () => {
  [client, linguist] = await Promise.all([
    newClient(),
    linguistWith([{ service: 'subtitling', language: 'ny' }]),
  ]);
});
afterAll(async () => {
  await prisma.$disconnect();
});

/** A subtitling order whose subtitle_timing task is in progress, with its (new) track. */
async function editing(user: SignedInUser = linguist) {
  const order = await subtitleOrder(client.id, user.id);
  await setTaskStatus(order.timingId, 'in_progress');
  const s = await openSubtitles(user, order.timingId);
  return { ...order, trackId: s.track.id, base: s.track.base_version };
}

const rowIds = (rows: unknown) => (rows as { id: string }[]).map((r) => r.id);

const save = (trackId: string, base: string, cues: object[], user = linguist) =>
  workPut(user, `/subtitle-tracks/${trackId}/cues`, { base_version: base, cues });

const seqs = async (trackId: string) =>
  (
    await prisma.subtitle_cues.findMany({
      where: { track_id: trackId },
      orderBy: { seq: 'asc' },
      select: { seq: true, text: true },
    })
  ).map((c) => `${c.seq}:${c.text}`);

describe('opening the subtitles', () => {
  it('creates a draft track (v1, srt, target language) once, read-only before the task starts', async () => {
    const order = await subtitleOrder(client.id, linguist.id);
    const first = await workGet(linguist, `/tasks/${order.timingId}/subtitles`);
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body).toMatchObject({
      track: {
        version: 1,
        status: 'draft',
        format: 'srt',
        track_type: 'subtitles',
        language: { code: 'en' },
        media_duration_ms: 600_000,
        base_version: expect.any(String),
      },
      editable: false,
      cues: [],
      brief: { glossaries: expect.any(Array), style_guides: expect.any(Array) },
    });
    // The source media to time against, as a short-lived stream URL (or null without one).
    expect(first.body).toHaveProperty('media');
    if (first.body.media) expect(first.body.media.url).toEqual(expect.any(String));
    const again = await workGet(linguist, `/tasks/${order.timingId}/subtitles`);
    expect(again.body.track.id).toBe(first.body.track.id);
    expect(
      await prisma.subtitle_tracks.count({ where: { service_request_id: order.requestId } }),
    ).toBe(1);
    // Not started, and the transcription before it is not finished: blocked, no changes yet.
    const blocked = await save(first.body.track.id, first.body.track.base_version, []);
    expectError(blocked, 409, 'TASK_BLOCKED');
    expect(blocked.body.error.details.unblock_hint).toBe('Waiting for: Transcription');
    // Earlier steps done but not started yet: TASK_NOT_EDITABLE (start it first).
    await prisma.tasks.update({ where: { id: order.transcribeId }, data: { status: 'approved' } });
    expectError(
      await save(first.body.track.id, first.body.track.base_version, []),
      409,
      'TASK_NOT_EDITABLE',
    );
  });

  it('falls back to the source language when the order has no target', async () => {
    const order = await subtitleOrder(client.id, linguist.id);
    await prisma.service_requests.update({
      where: { id: order.requestId },
      data: { target_language_id: null },
    });
    expect((await openSubtitles(linguist, order.timingId)).track).toMatchObject({
      language: { code: 'ny' },
    });
  });

  it('routes editors by task type: subtitles for timing and subtitling proofread, transcript otherwise', async () => {
    const proofreader = await linguistWith([{ service: 'subtitling', language: 'en' }]);
    const order = await subtitleOrder(client.id, linguist.id, { proofreaderId: proofreader.id });
    // Proofreading a subtitling order: the subtitles, not the transcript.
    expect((await workGet(proofreader, `/tasks/${order.proofreadId}/subtitles`)).status).toBe(200);
    expectError(
      await workGet(proofreader, `/tasks/${order.proofreadId}/transcript`),
      409,
      'TRANSCRIPT_NOT_AVAILABLE',
    );
    const detail = await workGet(proofreader, `/tasks/${order.proofreadId}`);
    expect(detail.body).toMatchObject({ has_transcript: false, has_subtitles: true });
    // Transcribing a subtitling order: the transcript, not the subtitles.
    expectError(
      await workGet(linguist, `/tasks/${order.transcribeId}/subtitles`),
      409,
      'SUBTITLES_NOT_AVAILABLE',
    );
    expect((await workGet(linguist, `/tasks/${order.transcribeId}/transcript`)).status).toBe(200);
    expect((await workGet(linguist, `/tasks/${order.transcribeId}`)).body).toMatchObject({
      has_transcript: true,
      has_subtitles: false,
    });
    // Transcription orders: proofread keeps the transcript and has no subtitles.
    const t = await workOrder(client.id, linguist.id, { proofreaderId: proofreader.id });
    expect((await workGet(proofreader, `/tasks/${t.proofreadId}/transcript`)).status).toBe(200);
    expectError(
      await workGet(proofreader, `/tasks/${t.proofreadId}/subtitles`),
      409,
      'SUBTITLES_NOT_AVAILABLE',
    );
  });

  it('keeps tracks to the assigned linguist: others get 404, clients and plain staff 403', async () => {
    const { timingId, trackId, base } = await editing();
    const other = await linguistWith([{ service: 'subtitling', language: 'ny' }]);
    expectError(await workGet(other, `/tasks/${timingId}/subtitles`), 404, 'NOT_FOUND');
    expectError(await save(trackId, base, [], other), 404, 'NOT_FOUND');
    expectError(await workPost(other, `/subtitle-tracks/${trackId}/check`), 404, 'NOT_FOUND');
    expectError(
      await workGet(other, `/subtitle-tracks/${trackId}/export?format=srt`),
      404,
      'NOT_FOUND',
    );
    expectError(await workGet(client, `/tasks/${timingId}/subtitles`), 403, 'LINGUIST_ONLY');
    const staff = await staffWith(['requests:view']);
    expectError(await save(trackId, base, [], staff), 403, 'LINGUIST_ONLY');
  });
});

describe('saving cues', () => {
  it('saves the whole list and stores char_count, reading speed and per-cue warnings', async () => {
    const { trackId, base } = await editing();
    const res = await save(trackId, base, [
      cue(1000, 3000, 'Moni, muli bwanji?'),
      cue(3000, 4000, 'Ndili bwino, zikomo\nkwambiri bambo.'),
    ]);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.saved).toMatchObject({ kept: 0, inserted: 2, deleted: 0, removed_ids: [] });
    expect(res.body.saved.inserted_ids).toEqual(rowIds(res.body.cues));
    expect(res.body.cues).toMatchObject([
      { seq: 1, char_count: 18, reading_speed_cps: '9.00', warnings: [] },
      // 34 characters (the line break does not count) in 1 second.
      { seq: 2, char_count: 34, reading_speed_cps: '34.00', warnings: ['READING_SPEED_TOO_HIGH'] },
    ]);
    expect(res.body.track.base_version).not.toBe(base);

    // Update one, drop one, add one; seq order wins over list order.
    const [first] = res.body.cues as { id: string }[];
    const next = await save(trackId, res.body.track.base_version as string, [
      cue(6000, 8000, 'Second', { seq: 2 }),
      cue(1000, 3000, 'Moni!', { id: first.id, seq: 1 }),
    ]);
    expect(next.status, JSON.stringify(next.body)).toBe(200);
    const [, dropped] = res.body.cues as { id: string }[];
    // Ids stay stable: the cue sent back keeps its id; the new one is listed, the dropped one too.
    expect(next.body.saved).toEqual({
      kept: 1,
      inserted: 1,
      deleted: 1,
      inserted_ids: [next.body.cues[1].id],
      removed_ids: [dropped.id],
    });
    expect(await seqs(trackId)).toEqual(['1:Moni!', '2:Second']);
    expect(next.body.cues[0]).toMatchObject({ id: first.id, char_count: 5 });
  });

  it('keeps every cue id across saves when the editor sends the ids back (line comments)', async () => {
    const { trackId, base } = await editing();
    const one = await save(trackId, base, [
      cue(1000, 2000, 'One'),
      cue(2500, 3500, 'Two'),
      cue(4000, 5000, 'Three'),
    ]);
    const ids = rowIds(one.body.cues);
    // Edit texts and times, insert a cue between: the three ids are unchanged.
    const two = await save(trackId, one.body.track.base_version as string, [
      cue(1000, 2100, 'One, edited', { id: ids[0] }),
      cue(2200, 2400, 'New'),
      cue(2500, 3600, 'Two, edited', { id: ids[1] }),
      cue(4000, 5000, 'Three', { id: ids[2] }),
    ]);
    expect(two.status, JSON.stringify(two.body)).toBe(200);
    const after = rowIds(two.body.cues);
    expect([after[0], after[2], after[3]]).toEqual(ids);
    expect(two.body.saved).toMatchObject({ inserted_ids: [after[1]], removed_ids: [] });
  });

  it('refuses a stale base_version with 409 VERSION_CONFLICT and the current state', async () => {
    const { trackId, base } = await editing();
    const ok = await save(trackId, base, [cue(0, 2000, 'Mine')]);
    expect(ok.status).toBe(200);
    const err = expectError(
      await save(trackId, base, [cue(0, 2000, 'Theirs')]),
      409,
      'VERSION_CONFLICT',
    );
    expect(err.details).toMatchObject({
      current: { track: { base_version: ok.body.track.base_version }, cues: [{ text: 'Mine' }] },
    });
    expect(await seqs(trackId)).toEqual(['1:Mine']);
  });

  it('validates cues: times, seq 1..n, length, size and unknown fields', async () => {
    const { trackId, base } = await editing();
    const bad: object[][] = [
      [cue(2000, 2000, 'Same time')],
      [cue(3000, 1000, 'Backwards')],
      [cue(0, 1000, 'A', { seq: 1 }), cue(1000, 2000, 'B', { seq: 3 })],
      [cue(0, 1000, 'A', { seq: 1 }), cue(1000, 2000, 'B', { seq: 1 })],
      [cue(0, 1000, 'A', { seq: 1 }), cue(1000, 2000, 'B')],
      [cue(0, 1000, 'x'.repeat(501))],
      [cue(0, 1000, 'A', { speaker: 'S1' })],
      Array.from({ length: 3001 }, (_, i) => cue(i * 10, i * 10 + 5, 'x')),
    ];
    for (const cues of bad) {
      expectError(await save(trackId, base, cues), 400, 'VALIDATION_ERROR');
    }
    expectError(await save(trackId, 'yesterday', []), 400, 'VALIDATION_ERROR');
    expectError(
      await workPut(linguist, `/subtitle-tracks/${trackId}/cues`, {
        base_version: base,
        cues: [],
        x: 1,
      }),
      400,
      'VALIDATION_ERROR',
    );
    expectError(await save('not-a-uuid', base, []), 400, 'VALIDATION_ERROR');
    // A cue id from another track.
    const other = await editing();
    const theirs = await save(other.trackId, other.base, [cue(0, 1000, 'Other')]);
    expectError(
      await save(trackId, base, [cue(0, 1000, 'Steal', { id: theirs.body.cues[0].id as string })]),
      422,
      'INVALID_CUES',
    );
  });

  it('inserts, edits and deletes single cues keeping seq 1..n and derived fields current', async () => {
    const { trackId, base } = await editing();
    await save(trackId, base, [cue(0, 2000, 'One'), cue(3000, 5000, 'Three')]);
    const inserted = await workPost(linguist, `/subtitle-tracks/${trackId}/cues`, {
      seq: 2,
      start_ms: 2000,
      end_ms: 2950,
      text: 'Two',
    });
    expect(inserted.status, JSON.stringify(inserted.body)).toBe(201);
    expect(inserted.body.cue).toMatchObject({ seq: 2, char_count: 3, warnings: ['TOO_SHORT'] });
    expect(await seqs(trackId)).toEqual(['1:One', '2:Two', '3:Three']);
    // Cue 3's gap to cue 2 (50 ms) is stored on cue 3.
    const three = await prisma.subtitle_cues.findFirstOrThrow({
      where: { track_id: trackId, seq: 3 },
    });
    expect(three.warnings).toEqual(['GAP_TOO_SMALL']);

    const cueId = inserted.body.cue.id as string;
    const patched = await workPatch(linguist, `/subtitle-tracks/${trackId}/cues/${cueId}`, {
      end_ms: 3000,
      text: 'Two two',
    });
    expect(patched.status, JSON.stringify(patched.body)).toBe(200);
    expect(patched.body.cue).toMatchObject({
      char_count: 7,
      reading_speed_cps: '7.00',
      warnings: [],
    });
    const recomputed = await prisma.subtitle_cues.findFirstOrThrow({
      where: { track_id: trackId, seq: 3 },
    });
    expect(recomputed.warnings).toEqual([]);
    expectError(
      await workPatch(linguist, `/subtitle-tracks/${trackId}/cues/${cueId}`, { start_ms: 4000 }),
      400,
      'VALIDATION_ERROR',
    );
    expectError(
      await workPatch(linguist, `/subtitle-tracks/${trackId}/cues/${cueId}`, {}),
      400,
      'VALIDATION_ERROR',
    );

    expect((await workDelete(linguist, `/subtitle-tracks/${trackId}/cues/${cueId}`)).status).toBe(
      200,
    );
    expect(await seqs(trackId)).toEqual(['1:One', '2:Three']);
    expectError(
      await workDelete(linguist, `/subtitle-tracks/${trackId}/cues/${cueId}`),
      404,
      'NOT_FOUND',
    );
    // Appends at the end when seq is left out (or too large).
    const last = await workPost(linguist, `/subtitle-tracks/${trackId}/cues`, {
      seq: 99,
      start_ms: 6000,
      end_ms: 8000,
      text: 'Last',
    });
    expect(last.body.cue.seq).toBe(3);
  });
});

describe('checks and export', () => {
  it('reports every rule per cue: blocking errors and warnings separately', async () => {
    const { trackId, base } = await editing();
    const cues = [
      cue(0, 2000, 'Fine'),
      cue(3000, 4000, 'a'.repeat(22)), // 22 cps: warning
      cue(5000, 6000, 'b'.repeat(30)), // 30 cps: error
      cue(7000, 9000, '   '),
      cue(10000, 12000, 'one\ntwo\nthree'),
      cue(13000, 16000, 'c'.repeat(43)),
      cue(17000, 17500, 'Hi'),
      cue(18000, 26000, 'Long'),
      cue(26040, 28000, 'Gap'),
      cue(27500, 29000, 'Overlap'),
    ];
    const saved = await save(trackId, base, cues);
    expect(saved.status).toBe(200);
    const res = await workPost(linguist, `/subtitle-tracks/${trackId}/check`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    // Since B7 every problem is a warning by default: passed, nothing blocks.
    expect(res.body).toMatchObject({ cue_count: 10, passed: true, errors: [], block_submit: [] });
    const bySeq = (list: { seq: number; code: string }[]) =>
      list.map((i) => `${i.seq}:${i.code}`).sort();
    expect(bySeq(res.body.warnings)).toEqual(
      [
        '2:READING_SPEED_HIGH',
        '10:OVERLAP',
        '3:READING_SPEED_TOO_HIGH',
        '4:EMPTY_TEXT',
        '5:TOO_MANY_LINES',
        '6:LINE_TOO_LONG',
        '7:TOO_SHORT',
        '8:TOO_LONG',
        '9:GAP_TOO_SMALL',
      ].sort(),
    );
    const long = (res.body.warnings as { code: string }[]).find((w) => w.code === 'LINE_TOO_LONG');
    expect(long).toEqual(
      expect.objectContaining({
        cue_id: expect.any(String),
        message: expect.any(String),
        limit: 42,
        value: 43,
      }),
    );
    // block_submit true: the rules that blocked before B7 are errors again.
    try {
      await setSetting('quality.checks.block_submit', true);
      const strict = await workPost(linguist, `/subtitle-tracks/${trackId}/check`);
      expect(strict.body.passed).toBe(false);
      expect(bySeq(strict.body.errors)).toHaveLength(8);
      expect(bySeq(strict.body.warnings)).toEqual(['2:READING_SPEED_HIGH']);
      // A list blocks only the rules it names.
      await setSetting('quality.checks.block_submit', ['OVERLAP']);
      const one = await workPost(linguist, `/subtitle-tracks/${trackId}/check`);
      expect(bySeq(one.body.errors)).toEqual(['10:OVERLAP']);
    } finally {
      await clearSetting('quality.checks.block_submit');
    }
    // Read-only: nothing changed.
    expect(await trackBase(trackId)).toBe(saved.body.track.base_version);
    expectError(
      await workPost(linguist, `/subtitle-tracks/${trackId}/check`, { strict: true }),
      400,
      'VALIDATION_ERROR',
    );
  });

  it('uses the review limits (settings quality.checks.*) for warnings, check and submit', async () => {
    const { trackId, base, timingId } = await editing();
    // 18 characters in 1 second: fine with the default maximum (25 per second).
    const fine = await save(trackId, base, [cue(1000, 2000, 'Moni, muli bwanji?')]);
    expect(fine.body.cues[0].warnings).toEqual([]);
    try {
      await setSetting('quality.checks.max_cps', 15);
      await setSetting('quality.checks.max_chars_per_line', 12);
      const res = await workPost(linguist, `/subtitle-tracks/${trackId}/check`);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body.limits).toMatchObject({ max_cps: 15, max_chars_per_line: 12 });
      const warnings = res.body.warnings as { code: string }[];
      expect(warnings.map((e) => e.code).sort()).toEqual([
        'LINE_TOO_LONG',
        'READING_SPEED_TOO_HIGH',
      ]);
      // Saving stores the warnings with the same limits; submit refuses the cue only while
      // block_submit lists the rule.
      const again = await save(trackId, fine.body.track.base_version as string, [
        cue(1000, 2000, 'Moni, muli bwanji?', { id: fine.body.cues[0].id }),
      ]);
      expect(again.body.cues[0].warnings).toEqual(['LINE_TOO_LONG', 'READING_SPEED_TOO_HIGH']);
      await setSetting('quality.checks.block_submit', ['READING_SPEED_TOO_HIGH']);
      const refused = expectError(
        await workPost(linguist, `/tasks/${timingId}/submit`),
        422,
        'SUBMIT_CHECKS_FAILED',
      );
      expect(refused.details).toMatchObject({
        errors: [{ code: 'READING_SPEED_TOO_HIGH', limit: 15 }],
        warnings: [{ code: 'LINE_TOO_LONG', limit: 12 }],
        block_submit: ['READING_SPEED_TOO_HIGH'],
      });
    } finally {
      await clearSetting('quality.checks.block_submit');
      await clearSetting('quality.checks.max_cps');
      await clearSetting('quality.checks.max_chars_per_line');
    }
  });

  it('exports SRT and WebVTT downloads (audited)', async () => {
    const { trackId, base } = await editing();
    await save(trackId, base, [
      cue(1000, 2500, 'Moni\r\n\r\nbwanji'),
      cue(3_723_004, 3_725_000, 'Late --> cue'),
    ]);
    const srt = await workGet(linguist, `/subtitle-tracks/${trackId}/export?format=srt`)
      .buffer(true)
      .parse(binaryParser);
    expect(srt.status).toBe(200);
    expect(srt.headers['content-type']).toContain('application/x-subrip');
    expect(srt.headers['content-disposition']).toMatch(
      /attachment; filename="?.*-subtitles-v1-en\.srt/,
    );
    expect((srt.body as Buffer).toString('utf8')).toBe(
      '1\n00:00:01,000 --> 00:00:02,500\nMoni\nbwanji\n\n2\n01:02:03,004 --> 01:02:05,000\nLate --> cue\n',
    );
    const vtt = await workGet(linguist, `/subtitle-tracks/${trackId}/export?format=vtt`)
      .buffer(true)
      .parse(binaryParser);
    expect(vtt.headers['content-type']).toContain('text/vtt');
    expect((vtt.body as Buffer).toString('utf8')).toBe(
      'WEBVTT\n\n1\n00:00:01.000 --> 00:00:02.500\nMoni\nbwanji\n\n2\n01:02:03.004 --> 01:02:05.000\nLate -> cue\n',
    );
    expect(await auditCount(trackId, 'subtitles.export')).toBe(2);
    expectError(
      await workGet(linguist, `/subtitle-tracks/${trackId}/export?format=docx`),
      400,
      'VALIDATION_ERROR',
    );
  });
});

describe('submitting subtitle timing', () => {
  it('runs the subtitle checks: warnings never block; empty work and block_submit do', async () => {
    const order = await subtitleOrder(client.id, linguist.id);
    await setTaskStatus(order.timingId, 'in_progress');
    const none = expectError(
      await workPost(linguist, `/tasks/${order.timingId}/submit`),
      422,
      'SUBMIT_CHECKS_FAILED',
    );
    expect(none.details).toMatchObject({ errors: [{ code: 'NO_SUBTITLES' }] });

    const s = await openSubtitles(linguist, order.timingId);
    const saved = await save(s.track.id, s.track.base_version, [
      cue(0, 2000, 'Fine'),
      cue(1500, 3000, 'Overlaps'),
    ]);
    try {
      await setSetting('quality.checks.block_submit', true);
      const failed = expectError(
        await workPost(linguist, `/tasks/${order.timingId}/submit`),
        422,
        'SUBMIT_CHECKS_FAILED',
      );
      expect(failed.details).toMatchObject({ errors: [{ code: 'OVERLAP', seq: 2 }] });
    } finally {
      await clearSetting('quality.checks.block_submit');
    }

    await save(s.track.id, saved.body.track.base_version as string, [
      cue(0, 2000, 'Fine'),
      cue(2000, 3000, 'a'.repeat(22)),
    ]);
    const ok = await workPost(linguist, `/tasks/${order.timingId}/submit`);
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body).toMatchObject({
      status: 'submitted',
      warnings: [{ code: 'READING_SPEED_HIGH', seq: 2 }],
    });
    // Submitted: no more changes.
    expectError(
      await workPost(linguist, `/subtitle-tracks/${s.track.id}/cues`, cue(5000, 7000, 'Late')),
      409,
      'TASK_NOT_EDITABLE',
    );
  });
});

describe('submitting with warnings (B7)', () => {
  it('submits overlapping, too fast cues and the reviewer sees the same warnings', async () => {
    const reviewer = await staffWith(['quality:review']);
    const order = await subtitleOrder(client.id, linguist.id);
    await setTaskStatus(order.timingId, 'in_progress');
    const s = await openSubtitles(linguist, order.timingId);
    await save(s.track.id, s.track.base_version, [
      cue(0, 2000, 'Fine'),
      cue(1500, 3000, 'Overlaps and is far too fast to read: '.repeat(2).trim()),
    ]);
    const ok = await workPost(linguist, `/tasks/${order.timingId}/submit`);
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    const codes = (ok.body.warnings as { code: string }[]).map((w) => w.code).sort();
    expect(codes).toEqual(expect.arrayContaining(['OVERLAP', 'READING_SPEED_TOO_HIGH']));
    const work = await adminGet(reviewer, `/tasks/${order.timingId}/work`);
    expect(work.status, JSON.stringify(work.body)).toBe(200);
    expect(work.body.warnings_source).toBe('submission');
    expect(work.body.warnings).toEqual(ok.body.warnings);
    expect(work.body.checks.overlaps.count).toBe(1);
    expect(work.body.checks.over_max_cps.count).toBe(1);
  });
});

describe('pure helpers', () => {
  it('counts characters without line breaks and computes reading speed', () => {
    expect(charCount('ab\r\ncd \n ef')).toBe(6);
    expect(readingSpeed('abcdef', 0, 2000)).toBe(3);
    expect(readingSpeed('abc', 0, 0)).toBe(0);
    expect(checkTrack([]).errors).toEqual([]);
    expect(toSrtFile([{ start_ms: 0, end_ms: 1000, text: '\n' }])).toBe('\n');
    expect(toVttFile([])).toBe('WEBVTT\n\n');
  });
});

async function trackBase(trackId: string) {
  const t = await prisma.subtitle_tracks.findUniqueOrThrow({ where: { id: trackId } });
  return t.updated_at.toISOString();
}

describe('GET /subtitle-tracks/{id}/transcript-import (Prompt B8)', () => {
  /** A transcript for the order's transcribe task, in `language`, with these segments. */
  async function transcriptFor(
    order: { requestId: string },
    language: string,
    segments: { start: number; end: number; text: string; speaker?: string }[],
    status = 'draft',
  ) {
    const request = await prisma.service_requests.findUniqueOrThrow({
      where: { id: order.requestId },
      select: { file_id: true },
    });
    const lang = await prisma.languages.findUniqueOrThrow({ where: { code: language } });
    const transcript = await prisma.transcripts.create({
      data: {
        service_request_id: order.requestId,
        file_id: request.file_id!,
        language_id: lang.id,
        status,
      },
    });
    const speakers = new Map<string, string>();
    for (const name of new Set(segments.flatMap((s) => (s.speaker ? [s.speaker] : [])))) {
      const row = await prisma.transcript_speakers.create({
        data: { transcript_id: transcript.id, label: `Speaker ${speakers.size + 1}`, name },
      });
      speakers.set(name, row.id);
    }
    await prisma.transcript_segments.createMany({
      data: segments.map((s, i) => ({
        transcript_id: transcript.id,
        seq: i + 1,
        start_ms: s.start,
        end_ms: s.end,
        text: s.text,
        speaker_id: s.speaker ? speakers.get(s.speaker)! : null,
      })),
    });
    return transcript;
  }

  /** A subtitling order in Chichewa (no target: the track is in the source language). */
  async function chichewaEditing(user: SignedInUser = linguist) {
    const order = await subtitleOrder(client.id, user.id);
    await prisma.service_requests.update({
      where: { id: order.requestId },
      data: { target_language_id: null },
    });
    await setTaskStatus(order.timingId, 'in_progress');
    const s = await openSubtitles(user, order.timingId);
    return { ...order, trackId: s.track.id };
  }

  const LONG =
    'Takulandirani ku pulogalamu ya mmawa uno pa wailesi yathu. ' +
    'Lero tikambirana za ulimi, mvula ndi misika ya chigawo chapakati. ' +
    'Mlendo wathu woyamba walima chimanga pafupi ndi Lilongwe kwa zaka makumi awiri.';

  it('proposes cues from the submitted transcript: long segments split, no overlaps, nothing saved', async () => {
    const order = await chichewaEditing();
    const transcript = await transcriptFor(order, 'ny', [
      { start: 0, end: 21_000, text: LONG, speaker: 'Chisomo' },
      { start: 20_500, end: 23_000, text: 'Zikomo kwambiri.' },
      { start: 23_000, end: 24_000, text: '  ' },
    ]);
    await setTaskStatus(order.transcribeId, 'submitted');

    const res = await workGet(linguist, `/subtitle-tracks/${order.trackId}/transcript-import`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({
      track_id: order.trackId,
      source_task_id: order.transcribeId,
      source_transcript_id: transcript.id,
      source_version: 1,
      language: { code: 'ny' },
    });
    const cues = res.body.cues as {
      start_ms: number;
      end_ms: number;
      text: string;
      speaker?: string;
    }[];
    expect(res.body.cue_count).toBe(cues.length);
    expect(cues.length).toBeGreaterThan(3);
    for (const [i, c] of cues.entries()) {
      expect(c.end_ms).toBeGreaterThan(c.start_ms);
      for (const line of c.text.split('\n')) expect(line.length).toBeLessThanOrEqual(42);
      if (cues[i + 1]) expect(cues[i + 1].start_ms).toBeGreaterThanOrEqual(c.end_ms);
    }
    expect(cues[0]).toMatchObject({ start_ms: 0, speaker: 'Chisomo' });
    expect(cues.at(-1)).toMatchObject({ text: 'Zikomo kwambiri.' });
    expect(res.body.warnings).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: 'EMPTY_SEGMENT_SKIPPED' })]),
    );
    // Nothing is saved.
    expect(await prisma.subtitle_cues.count({ where: { track_id: order.trackId } })).toBe(0);
  });

  it('answers 404 NO_TRANSCRIPT_AVAILABLE with the reason', async () => {
    const order = await chichewaEditing();
    const path = `/subtitle-tracks/${order.trackId}/transcript-import`;
    const none = expectError(await workGet(linguist, path), 404, 'NO_TRANSCRIPT_AVAILABLE');
    expect(none.details).toMatchObject({ reason: 'no_transcript' });

    await transcriptFor(order, 'ny', [{ start: 0, end: 2000, text: 'Moni.' }]);
    const draft = expectError(await workGet(linguist, path), 404, 'NO_TRANSCRIPT_AVAILABLE');
    expect(draft.details).toMatchObject({ reason: 'not_submitted' });

    // Subtitles in English, transcript in Chichewa.
    const english = await editing();
    await transcriptFor(english, 'ny', [{ start: 0, end: 2000, text: 'Moni.' }]);
    await setTaskStatus(english.transcribeId, 'approved');
    const other = expectError(
      await workGet(linguist, `/subtitle-tracks/${english.trackId}/transcript-import`),
      404,
      'NO_TRANSCRIPT_AVAILABLE',
    );
    expect(other.details).toMatchObject({
      reason: 'other_language',
      transcript_language: 'ny',
      track_language: 'en',
    });
  });

  it("never uses another request's transcript, and strangers get 404", async () => {
    const mine = await chichewaEditing();
    const elsewhere = await subtitleOrder(client.id, linguist.id);
    await transcriptFor(elsewhere, 'ny', [{ start: 0, end: 2000, text: 'Not this one.' }]);
    await setTaskStatus(elsewhere.transcribeId, 'approved');
    expectError(
      await workGet(linguist, `/subtitle-tracks/${mine.trackId}/transcript-import`),
      404,
      'NO_TRANSCRIPT_AVAILABLE',
    );

    const other = await linguistWith([{ service: 'subtitling', language: 'ny' }]);
    expectError(
      await workGet(other, `/subtitle-tracks/${mine.trackId}/transcript-import`),
      404,
      'NOT_FOUND',
    );
    expectError(
      await workGet(client, `/subtitle-tracks/${mine.trackId}/transcript-import`),
      403,
      'LINGUIST_ONLY',
    );
    expectError(
      await workGet(linguist, '/subtitle-tracks/x/transcript-import'),
      400,
      'VALIDATION_ERROR',
    );
  });
});
