import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedNotificationTemplates } from '../../../../prisma/notification-templates.js';
import { adminGet, adminPost, idsOf, rowsOf, staffWith } from '../../../../tests/helpers/admin.js';
import { expectError } from '../../../../tests/helpers/auth.js';
import { clearSetting, linguistWith, setSetting } from '../../../../tests/helpers/linguists.js';
import { newClient, type Client } from '../../../../tests/helpers/projects.js';
import type { SignedInUser } from '../../../../tests/helpers/staff.js';
import {
  openTranscript,
  seg,
  setTaskStatus,
  subtitleOrder,
  workGet,
  workOrder,
  workPost,
  workPut,
} from '../../../../tests/helpers/work.js';
import { app } from '../../../app.js';
import { prisma } from '../../../lib/prisma.js';
import { notificationsSettled } from '../../../services/notification.service.js';

/*
 * Prompt B5: staff read of submitted work, review decisions with line comments, review
 * records and rounds, the linguist's review block, notifications and the review queue.
 */

const api = request(app);

let client: Client;
let linguist: SignedInUser;
let proofreader: SignedInUser;
let subtitler: SignedInUser;
let editor: SignedInUser;
let reviewer: SignedInUser;
let viewer: SignedInUser;
let outsider: SignedInUser;
let ownReviewer: SignedInUser;

beforeAll(async () => {
  await seedNotificationTemplates(prisma);
  [client, linguist, proofreader, subtitler, editor, reviewer, viewer, outsider, ownReviewer] =
    await Promise.all([
      newClient(),
      linguistWith([{ service: 'transcription', language: 'ny' }]),
      linguistWith([{ service: 'transcription', language: 'ny' }]),
      linguistWith([
        { service: 'subtitling', language: 'ny' },
        { service: 'subtitling', language: 'en' },
      ]),
      staffWith(['tasks:view', 'tasks:edit']),
      // A reviewer: quality:review without tasks:edit (and without files:download).
      staffWith(['quality:review']),
      staffWith(['tasks:view']),
      staffWith(['support:view']),
      staffWith(['quality:review'], 'own'),
    ]);
});
afterAll(async () => {
  await clearSetting('quality.checks.max_cps');
  await notificationsSettled();
  await prisma.$disconnect();
});

const notificationOf = async (userId: string, eventType: string, entityId: string) => {
  await notificationsSettled();
  return prisma.notifications.findMany({
    where: { user_id: userId, event_type: eventType, entity_id: entityId },
    select: { data: true },
  });
};

type Segment = { id: string; text: string; start_ms: number; end_ms: number };

/** A transcription order whose transcribe task the linguist submitted (round 1). */
async function submittedTranscript() {
  const order = await workOrder(client.id, linguist.id, { proofreaderId: proofreader.id });
  expect((await workPost(linguist, `/tasks/${order.taskId}/start`)).status).toBe(200);
  const t = await openTranscript(linguist, order.taskId);
  const tid = t.transcript.id;
  const speaker = (await workPost(linguist, `/transcripts/${tid}/speakers`, { label: 'S1' }))
    .body as { id: string };
  const saved = await workPut(linguist, `/transcripts/${tid}/segments`, {
    base_version: t.transcript.base_version,
    segments: [
      seg(0, 300_000, 'Moni nonse', { speaker_id: speaker.id }),
      seg(300_000, 600_000, 'Zikomo', { speaker_id: speaker.id }),
    ],
  });
  expect(saved.status, JSON.stringify(saved.body)).toBe(200);
  const submit = await workPost(linguist, `/tasks/${order.taskId}/submit`);
  expect(submit.status, JSON.stringify(submit.body)).toBe(200);
  return { ...order, transcriptId: tid, speakerId: speaker.id };
}

describe('GET /admin/tasks/{taskId}/work (staff read of submitted work)', () => {
  it('answers the submitted transcript to tasks:view and quality:review, and no one else', async () => {
    const order = await submittedTranscript();
    for (const user of [reviewer, viewer, editor]) {
      const res = await adminGet(user, `/tasks/${order.taskId}/work`);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body).toMatchObject({
        kind: 'transcript',
        round: 1,
        version: 1,
        task: { id: order.taskId, status: 'submitted', round: 1 },
        transcript: { id: order.transcriptId, language: { code: 'ny' } },
        track: null,
        cues: null,
        previous_submission: null,
        media: {
          file_id: order.fileId,
          stream_path: `/files/${order.fileId}/stream`,
          waveform_path: `/files/${order.fileId}/waveform`,
        },
        checks: { total: 2, empty: { count: 0 }, overlaps: { count: 0 }, over_max_cps: null },
        reviews: [],
      });
      expect(res.body.submitted_at).not.toBeNull();
      expect(rowsOf<Segment>(res.body.segments).map((s) => s.text)).toEqual([
        'Moni nonse',
        'Zikomo',
      ]);
      expect(res.body.segments[0].speaker).toMatchObject({ id: order.speakerId, label: 'S1' });
    }
    expectError(await adminGet(outsider, `/tasks/${order.taskId}/work`), 403, 'PERMISSION_DENIED');
    expect((await adminGet(linguist, `/tasks/${order.taskId}/work`)).status).toBe(403);
    expect((await adminGet(client, `/tasks/${order.taskId}/work`)).status).toBe(403);
    expect((await api.get(`/api/v1/admin/tasks/${order.taskId}/work`)).status).toBe(401);
    // Scope own: not assigned to the reviewer -> not found.
    expectError(await adminGet(ownReviewer, `/tasks/${order.taskId}/work`), 404, 'NOT_FOUND');
  });

  it('never answers another task, work not submitted yet, or tasks without work', async () => {
    const order = await submittedTranscript();
    // The proofread task of the same order has not been submitted.
    const notYet = expectError(
      await adminGet(reviewer, `/tasks/${order.proofreadId}/work`),
      409,
      'WORK_NOT_SUBMITTED',
    );
    expect(notYet.details).toMatchObject({ status: 'queued' });
    expectError(
      await adminGet(reviewer, `/tasks/${order.intakeId}/work`),
      409,
      'NO_REVIEWABLE_WORK',
    );
    expectError(await adminGet(reviewer, `/tasks/${randomUUID()}/work`), 404, 'NOT_FOUND');
    expectError(await adminGet(reviewer, '/tasks/not-a-uuid/work'), 400, 'VALIDATION_ERROR');
  });

  it('lets reviewers stream the source media only while the task is in review', async () => {
    const order = await submittedTranscript();
    const stream = await api.get(`/api/v1/files/${order.fileId}/stream`).set(reviewer.auth);
    expect(stream.status, JSON.stringify(stream.body)).toBe(200);
    expect(stream.body.url).toBeTruthy();
    expect(
      (await api.get(`/api/v1/files/${order.fileId}/waveform`).set(reviewer.auth)).status,
    ).toBe(200);
    // Streaming, not downloading.
    expect(
      (await api.get(`/api/v1/files/${order.fileId}/download`).set(reviewer.auth)).status,
    ).toBe(404);
    // Not for staff without a reviewing permission, nor for reviewers out of scope.
    expect((await api.get(`/api/v1/files/${order.fileId}/stream`).set(outsider.auth)).status).toBe(
      404,
    );
    expect(
      (await api.get(`/api/v1/files/${order.fileId}/stream`).set(ownReviewer.auth)).status,
    ).toBe(404);
    // Once decided, the file is no longer in review.
    expect(
      (await adminPost(reviewer, `/tasks/${order.taskId}/status`, { to: 'approved' })).status,
    ).toBe(200);
    expect((await api.get(`/api/v1/files/${order.fileId}/stream`).set(reviewer.auth)).status).toBe(
      404,
    );
  });
});

describe('reading the last submission while the linguist reworks it', () => {
  it('answers the snapshot with editing_in_progress, never the work in progress', async () => {
    const order = await submittedTranscript();
    const submitted = await adminGet(reviewer, `/tasks/${order.taskId}/work`);
    expect(submitted.body).toMatchObject({ round: 1, editing_in_progress: false });
    const [first] = rowsOf<Segment>(submitted.body.segments);
    await adminPost(reviewer, `/tasks/${order.taskId}/status`, {
      to: 'returned',
      reason: 'Fix the greeting',
      comments: [{ target_type: 'segment', target_id: first.id, text: 'Spelling' }],
    });
    const returned = await adminGet(reviewer, `/tasks/${order.taskId}/work`);
    expect(returned.status, JSON.stringify(returned.body)).toBe(200);
    expect(returned.body.editing_in_progress).toBe(true);

    // The linguist starts again and edits: the reviewer still sees the submitted text.
    expect((await workPost(linguist, `/tasks/${order.taskId}/start`)).status).toBe(200);
    const t = await openTranscript(linguist, order.taskId);
    const edited = await workPut(linguist, `/transcripts/${order.transcriptId}/segments`, {
      base_version: t.transcript.base_version,
      segments: t.segments.map((s, i) =>
        i === 0
          ? { id: s.id, start_ms: s.start_ms, end_ms: s.end_ms, text: 'Moni nonse, edited' }
          : { id: s.id, start_ms: s.start_ms, end_ms: s.end_ms, text: s.text },
      ),
    });
    expect(edited.status, JSON.stringify(edited.body)).toBe(200);
    // The segment kept its id, so the line comment still points at it.
    expect(edited.body.segments[0].id).toBe(first.id);
    const reworking = await adminGet(reviewer, `/tasks/${order.taskId}/work`);
    expect(reworking.status, JSON.stringify(reworking.body)).toBe(200);
    expect(reworking.body).toMatchObject({
      round: 1,
      editing_in_progress: true,
      task: { status: 'in_progress' },
    });
    expect(rowsOf<Segment>(reworking.body.segments)[0]).toMatchObject({
      id: first.id,
      text: 'Moni nonse',
    });
    expect(reworking.body.reviews).toHaveLength(1);
  });
});

describe('review decisions', () => {
  it('quality:review returns with line comments; the linguist sees them without the reviewer; a resubmission is round 2', async () => {
    const order = await submittedTranscript();
    const work = await adminGet(reviewer, `/tasks/${order.taskId}/work`);
    const [first, second] = rowsOf<Segment>(work.body.segments);

    // Comments must point at lines of this task's work.
    expectError(
      await adminPost(reviewer, `/tasks/${order.taskId}/status`, {
        to: 'returned',
        reason: 'Fix it',
        comments: [{ target_type: 'segment', target_id: randomUUID(), text: 'Here' }],
      }),
      422,
      'INVALID_COMMENT_TARGET',
    );
    expectError(
      await adminPost(reviewer, `/tasks/${order.taskId}/status`, {
        to: 'approved',
        comments: [{ target_type: 'segment', target_id: first.id, text: 'Nice' }],
      }),
      400,
      'VALIDATION_ERROR',
    );
    expectError(
      await adminPost(reviewer, `/tasks/${order.taskId}/status`, {
        to: 'returned',
        comments: [{ target_type: 'segment', target_id: first.id, text: 'No reason' }],
      }),
      400,
      'VALIDATION_ERROR',
    );
    expectError(
      await adminPost(reviewer, `/tasks/${order.taskId}/status`, {
        to: 'returned',
        reason: 'Too many',
        comments: Array.from({ length: 51 }, () => ({
          target_type: 'segment',
          target_id: first.id,
          text: 'x',
        })),
      }),
      400,
      'VALIDATION_ERROR',
    );

    const comments = [
      { target_type: 'segment', target_id: first.id, text: 'Spelling of the greeting' },
      { target_type: 'segment', target_id: second.id, text: 'Missing a word' },
    ];
    const returned = await adminPost(reviewer, `/tasks/${order.taskId}/status`, {
      to: 'returned',
      reason: 'Please fix the two lines marked',
      comments,
    });
    expect(returned.status, JSON.stringify(returned.body)).toBe(200);
    expect(returned.body.status).toBe('returned');

    const record = await prisma.quality_reviews.findFirstOrThrow({
      where: { task_id: order.taskId },
    });
    // round and line_comments columns (Prompt B6), and the JSON in comments as before.
    expect(record).toMatchObject({
      decision: 'returned',
      reviewer_id: reviewer.id,
      round: 1,
      line_comments: comments,
    });
    expect(JSON.parse(record.comments!)).toEqual({
      format: 'review.v1',
      round: 1,
      reason: 'Please fix the two lines marked',
      comments,
    });

    // The linguist: detail and list carry the review block, never the reviewer.
    const mine = await workGet(linguist, `/tasks/${order.taskId}`);
    expect(mine.status).toBe(200);
    expect(mine.body.review).toMatchObject({
      round: 1,
      status: 'changes_requested',
      last_decision: 'returned',
      decision_round: 1,
      reason: 'Please fix the two lines marked',
      comments,
      decided_by: 'Reviewer',
    });
    expect(mine.body.review.decided_at).not.toBeNull();
    expect(JSON.stringify(mine.body)).not.toContain(reviewer.id);
    const listed = rowsOf<{ id: string; review: { status: string } }>(
      (await workGet(linguist, '/tasks?page_size=100&status=returned')).body.results,
    ).find((t) => t.id === order.taskId);
    expect(listed?.review.status).toBe('changes_requested');

    const returnedNote = await notificationOf(linguist.id, 'task_returned', order.taskId);
    expect(returnedNote).toHaveLength(1);
    expect(returnedNote[0].data).toMatchObject({
      reason: 'Please fix the two lines marked',
      comment_count: '2',
    });
    expect(String((returnedNote[0].data as { task_link: string }).task_link)).toContain(
      `/work/tasks/${order.taskId}`,
    );

    // Rework and submit again: round 2; the comments stay readable while it is in review.
    expect((await workPost(linguist, `/tasks/${order.taskId}/start`)).status).toBe(200);
    const t = await openTranscript(linguist, order.taskId);
    const saved = await workPut(linguist, `/transcripts/${order.transcriptId}/segments`, {
      base_version: t.transcript.base_version,
      segments: [
        seg(0, 300_000, 'Moni nonse, mwadzuka bwanji', { speaker_id: order.speakerId }),
        seg(300_000, 600_000, 'Zikomo kwambiri', { speaker_id: order.speakerId }),
      ],
    });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect((await workPost(linguist, `/tasks/${order.taskId}/submit`)).status).toBe(200);
    const again = (await workGet(linguist, `/tasks/${order.taskId}`)).body;
    expect(again.review).toMatchObject({
      round: 2,
      status: 'in_review',
      last_decision: 'returned',
      decision_round: 1,
      comments,
    });

    const round2 = await adminGet(reviewer, `/tasks/${order.taskId}/work`);
    expect(round2.status).toBe(200);
    expect(round2.body.round).toBe(2);
    expect(rowsOf<Segment>(round2.body.segments).map((s) => s.text)).toEqual([
      'Moni nonse, mwadzuka bwanji',
      'Zikomo kwambiri',
    ]);
    expect(round2.body.previous_submission).toMatchObject({ round: 1, version: 1, cues: null });
    expect(rowsOf<Segment>(round2.body.previous_submission.segments).map((s) => s.text)).toEqual([
      'Moni nonse',
      'Zikomo',
    ]);
    expect(round2.body.reviews).toMatchObject([
      { round: 1, decision: 'returned', comments, reviewer: { id: reviewer.id } },
    ]);

    // Approval: round 2 record, the linguist is told, and the proofread step is unblocked.
    const approved = await adminPost(reviewer, `/tasks/${order.taskId}/status`, { to: 'approved' });
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    expect(rowsOf<{ task_id: string }>(approved.body.unblocked).map((u) => u.task_id)).toEqual([
      order.proofreadId,
    ]);
    expect(await prisma.quality_reviews.count({ where: { task_id: order.taskId } })).toBe(2);
    expect((await workGet(linguist, `/tasks/${order.taskId}`)).body.review).toMatchObject({
      round: 2,
      status: 'approved',
      last_decision: 'approved',
      decision_round: 2,
      reason: null,
      comments: [],
    });
    expect(await notificationOf(linguist.id, 'task_approved', order.taskId)).toHaveLength(1);
    const unblocked = await notificationOf(proofreader.id, 'task_unblocked', order.proofreadId);
    expect(unblocked).toHaveLength(1);
    expect(String((unblocked[0].data as { task_link: string }).task_link)).toContain(
      `/work/tasks/${order.proofreadId}`,
    );
  });

  it('quality:review decides only approved or returned, and only on submitted tasks', async () => {
    const order = await submittedTranscript();
    expectError(
      await adminPost(reviewer, `/tasks/${order.proofreadId}/status`, {
        to: 'cancelled',
        reason: 'No',
      }),
      403,
      'PERMISSION_DENIED',
    );
    // The intake step is approved already; the proofread step is queued, not submitted.
    expectError(
      await adminPost(reviewer, `/tasks/${order.proofreadId}/status`, { to: 'approved' }),
      403,
      'PERMISSION_DENIED',
    );
    expectError(
      await adminPost(reviewer, `/tasks/${order.taskId}/status`, { to: 'cancelled', reason: 'No' }),
      403,
      'PERMISSION_DENIED',
    );
    expectError(
      await adminPost(reviewer, `/tasks/${order.taskId}/status`, { to: 'skipped', reason: 'No' }),
      403,
      'PERMISSION_DENIED',
    );
    // Out of scope (own, not assigned) and no permission at all.
    expectError(
      await adminPost(ownReviewer, `/tasks/${order.taskId}/status`, { to: 'approved' }),
      404,
      'NOT_FOUND',
    );
    expectError(
      await adminPost(outsider, `/tasks/${order.taskId}/status`, { to: 'approved' }),
      403,
      'PERMISSION_DENIED',
    );
    // tasks:edit keeps every move.
    expect(
      (
        await adminPost(editor, `/tasks/${order.proofreadId}/status`, {
          to: 'cancelled',
          reason: 'Not needed',
        })
      ).status,
    ).toBe(200);
  });

  it('task_submitted reaches the reviewers in scope, linking to the review page', async () => {
    const order = await submittedTranscript();
    for (const user of [reviewer, editor]) {
      const rows = await notificationOf(user.id, 'task_submitted', order.taskId);
      expect(rows).toHaveLength(1);
      expect(String((rows[0].data as { task_link: string }).task_link)).toContain(
        `/admin/quality/${order.taskId}`,
      );
    }
    // Scope own and not assigned; or no reviewing permission.
    expect(await notificationOf(ownReviewer.id, 'task_submitted', order.taskId)).toHaveLength(0);
    expect(await notificationOf(viewer.id, 'task_submitted', order.taskId)).toHaveLength(0);
  });
});

describe('automatic checks on subtitles', () => {
  /** A subtitling order whose subtitle_timing task is submitted with these cues (written directly). */
  async function submittedCues(cues: [number, number, string][]) {
    const order = await subtitleOrder(client.id, subtitler.id);
    const track = await prisma.subtitle_tracks.create({
      data: {
        service_request_id: order.requestId,
        language_id: (await prisma.languages.findUniqueOrThrow({ where: { code: 'en' } })).id,
      },
      select: { id: true },
    });
    for (const [i, [start, end, text]] of cues.entries()) {
      await prisma.subtitle_cues.create({
        data: {
          track_id: track.id,
          seq: i + 1,
          start_ms: start,
          end_ms: end,
          text,
          char_count: text.length,
        },
      });
    }
    await setTaskStatus(order.transcribeId, 'approved');
    await setTaskStatus(order.timingId, 'submitted');
    await prisma.status_history.create({
      data: {
        entity_type: 'task',
        entity_id: order.timingId,
        from_status: 'in_progress',
        to_status: 'submitted',
      },
    });
    return order;
  }

  it('counts cues over the reading speed, overlaps, empty and long lines and small gaps, with limits from settings', async () => {
    const order = await submittedCues([
      [0, 2000, 'Good morning.'],
      [2100, 3000, 'Far too many words for one second.'], // 34 chars / 0.9 s
      [2900, 5000, 'Overlaps the cue before.'],
      [5050, 6000, 'Gap of 50 ms.'],
      [6100, 8000, ' '],
      [8100, 11_000, 'A line that is much longer than forty-two characters.'],
    ]);
    const res = await adminGet(reviewer, `/tasks/${order.timingId}/work`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ kind: 'subtitles', round: 1, segments: null });
    const cueIds = rowsOf(res.body.cues).map((c) => c.id);
    expect(res.body.checks).toEqual({
      limits: { max_cps: 25, max_chars_per_line: 42, max_lines_per_cue: 2, min_gap_ms: 80 },
      total: 6,
      empty: { count: 1, ids: [cueIds[4]] },
      overlaps: { count: 1, ids: [cueIds[2]] },
      over_max_cps: { count: 1, ids: [cueIds[1]] },
      long_lines: { count: 1, ids: [cueIds[5]] },
      small_gaps: { count: 1, ids: [cueIds[3]] },
      lines_with_problems: 5,
    });

    try {
      await setSetting('quality.checks.max_cps', 40);
      await setSetting('quality.checks.min_gap_ms', 40);
      const relaxed = await adminGet(reviewer, `/tasks/${order.timingId}/work`);
      expect(relaxed.body.checks.limits).toMatchObject({ max_cps: 40, min_gap_ms: 40 });
      expect(relaxed.body.checks.over_max_cps.count).toBe(0);
      expect(relaxed.body.checks.small_gaps.count).toBe(0);
    } finally {
      await clearSetting('quality.checks.max_cps');
      await clearSetting('quality.checks.min_gap_ms');
    }
  });

  it('gives each cue the transcript text spoken during it as source_text', async () => {
    const order = await submittedCues([
      [0, 2000, 'Good morning.'],
      [2100, 4000, 'Thank you.'],
    ]);
    const transcript = await prisma.transcripts.create({
      data: {
        service_request_id: order.requestId,
        file_id: order.fileId,
        language_id: (await prisma.languages.findUniqueOrThrow({ where: { code: 'ny' } })).id,
      },
      select: { id: true },
    });
    await prisma.transcript_segments.createMany({
      data: [
        {
          transcript_id: transcript.id,
          seq: 1,
          start_ms: 0,
          end_ms: 2000,
          text: 'Mwadzuka bwanji.',
        },
        { transcript_id: transcript.id, seq: 2, start_ms: 2100, end_ms: 4000, text: 'Zikomo.' },
      ],
    });
    const res = await adminGet(viewer, `/tasks/${order.timingId}/work`);
    expect(res.status).toBe(200);
    expect(rowsOf<{ source_text: string }>(res.body.cues).map((c) => c.source_text)).toEqual([
      'Mwadzuka bwanji.',
      'Zikomo.',
    ]);
  });
});

describe('review queue (GET /admin/tasks)', () => {
  it('adds language pair, priority and round, filters by them and sorts by submission', async () => {
    const order = await subtitleOrder(client.id, subtitler.id);
    await prisma.service_requests.update({
      where: { id: order.requestId },
      data: { priority: 'urgent' },
    });
    const older = new Date(Date.now() - 3_600_000);
    await prisma.tasks.update({
      where: { id: order.timingId },
      data: { status: 'submitted', submitted_at: new Date() },
    });
    await prisma.tasks.update({
      where: { id: order.transcribeId },
      data: { status: 'submitted', submitted_at: older },
    });
    await prisma.status_history.create({
      data: {
        entity_type: 'task',
        entity_id: order.transcribeId,
        from_status: 'in_progress',
        to_status: 'submitted',
      },
    });

    const queue = await adminGet(reviewer, `/tasks?status=submitted&request=${order.requestId}`);
    // quality:review alone does not open the list (tasks:view).
    expectError(queue, 403, 'PERMISSION_DENIED');

    const res = await adminGet(
      viewer,
      `/tasks?status=submitted&request=${order.requestId}&language_source=ny&language_target=EN&priority=urgent`,
    );
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    // Default for the review queue: oldest submission first.
    expect(idsOf(res.body.results)).toEqual([order.transcribeId, order.timingId]);
    expect(res.body.results[0]).toMatchObject({
      priority: 'urgent',
      round: 1,
      language_pair: {
        source: { code: 'ny', name: 'Chichewa' },
        target: { code: 'en', name: 'English' },
      },
      // Fields that were there before are kept.
      status: 'submitted',
      blocked: false,
      request: { id: order.requestId },
      pay: { rate_missing: true },
    });
    expect(res.body.results[0].submitted_at).not.toBeNull();
    expect(res.body.results[1].round).toBe(0);

    const newest = await adminGet(
      viewer,
      `/tasks?status=submitted&request=${order.requestId}&sort=-submitted_at`,
    );
    expect(idsOf(newest.body.results)).toEqual([order.timingId, order.transcribeId]);
    for (const filter of ['priority=normal', 'language_source=en', 'language_target=ny']) {
      const none = await adminGet(viewer, `/tasks?request=${order.requestId}&${filter}`);
      expect(none.body.count, filter).toBe(0);
    }
    for (const bad of ['priority=top', 'language_source=english', 'sort=priority']) {
      expectError(await adminGet(viewer, `/tasks?${bad}`), 400, 'VALIDATION_ERROR');
    }
  });

  it('types the status history of GET /admin/tasks/{taskId} as { from, to, reason, actor, at }', async () => {
    const order = await submittedTranscript();
    await adminPost(reviewer, `/tasks/${order.taskId}/status`, { to: 'returned', reason: 'Redo' });
    const res = await adminGet(viewer, `/tasks/${order.taskId}`);
    expect(res.status).toBe(200);
    expect(res.body.round).toBe(1);
    const last = res.body.history[res.body.history.length - 1];
    expect(last).toMatchObject({
      from: 'submitted',
      to: 'returned',
      reason: 'Redo',
      actor: { id: reviewer.id },
      // Kept for existing callers.
      from_status: 'submitted',
      to_status: 'returned',
      changed_by: { id: reviewer.id },
    });
    expect(last.at).toBe(last.changed_at);
  });
});
