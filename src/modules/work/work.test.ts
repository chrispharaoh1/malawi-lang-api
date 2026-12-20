import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adminGet, adminPost, idsOf, rowsOf, staffWith } from '../../../tests/helpers/admin.js';
import { expectError } from '../../../tests/helpers/auth.js';
import { clearSetting, linguistWith, setSetting } from '../../../tests/helpers/linguists.js';
import { newClient, type Client } from '../../../tests/helpers/projects.js';
import {
  auditCount,
  createUserWithRoles,
  type SignedInUser,
} from '../../../tests/helpers/staff.js';
import {
  openTranscript,
  seg,
  setTaskStatus,
  workGet,
  workOrder,
  workPatch,
  workPost,
  workPut,
} from '../../../tests/helpers/work.js';
import { app } from '../../app.js';
import { prisma } from '../../lib/prisma.js';
import { notificationsSettled } from '../../services/notification.service.js';

const api = request(app);

let client: Client;
let linguist: SignedInUser;
let other: SignedInUser;
let taskStaff: SignedInUser;

beforeAll(async () => {
  [client, linguist, other, taskStaff] = await Promise.all([
    newClient(),
    linguistWith([{ service: 'transcription', language: 'ny' }]),
    linguistWith([{ service: 'transcription', language: 'ny' }]),
    staffWith(['tasks:view', 'tasks:edit']),
  ]);
});
afterAll(async () => {
  await notificationsSettled();
  await prisma.$disconnect();
});

const statusOf = async (table: 'projects' | 'service_requests', id: string) =>
  table === 'projects'
    ? (await prisma.projects.findUniqueOrThrow({ where: { id }, select: { status: true } })).status
    : (await prisma.service_requests.findUniqueOrThrow({ where: { id }, select: { status: true } }))
        .status;

const notificationsFor = (userId: string, eventType: string, entityId: string) =>
  prisma.notifications.count({
    where: { user_id: userId, event_type: eventType, entity_id: entityId },
  });

describe('who may use /work', () => {
  it('needs a token, refuses clients and staff, and lets staff with a linguist profile in', async () => {
    expect((await api.get('/api/v1/work/tasks')).status).toBe(401);
    expectError(await workGet(client, '/tasks'), 403, 'LINGUIST_ONLY');
    expectError(await workGet(taskStaff, '/tasks'), 403, 'LINGUIST_ONLY');
    expectError(await workGet(taskStaff, '/dashboard'), 403, 'LINGUIST_ONLY');

    const staffLinguist = await createUserWithRoles(['officer']);
    await prisma.linguist_profiles.create({ data: { user_id: staffLinguist.id } });
    const res = await workGet(staffLinguist, '/tasks');
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    // Staff permissions give nothing extra here: only their own tasks.
    expect(res.body.count).toBe(0);
  });

  it("isolates linguists: other people's tasks answer 404", async () => {
    const mine = await workOrder(client.id, linguist.id);
    const theirs = await workOrder(client.id, other.id);
    const listed = idsOf((await workGet(linguist, '/tasks?page_size=100')).body.results);
    expect(listed).toContain(mine.taskId);
    expect(listed).not.toContain(theirs.taskId);
    // Staff steps and unassigned tasks of my own order are not listed either.
    expect(listed).not.toContain(mine.intakeId);
    expect(listed).not.toContain(mine.proofreadId);

    for (const path of ['', '/files', '/brief', '/transcript']) {
      expectError(await workGet(linguist, `/tasks/${theirs.taskId}${path}`), 404, 'NOT_FOUND');
    }
    for (const action of ['start', 'submit']) {
      expectError(await workPost(linguist, `/tasks/${theirs.taskId}/${action}`), 404, 'NOT_FOUND');
    }
    // A staff-only task assigned to a linguist (should not happen) stays hidden too.
    await prisma.tasks.update({ where: { id: mine.intakeId }, data: { assignee_id: linguist.id } });
    expectError(await workGet(linguist, `/tasks/${mine.intakeId}`), 404, 'NOT_FOUND');
    // Their transcript is hidden as well.
    await setTaskStatus(theirs.taskId, 'in_progress');
    const transcript = await openTranscript(other, theirs.taskId);
    expectError(
      await workGet(linguist, `/transcripts/${transcript.transcript.id}/speakers`),
      404,
      'NOT_FOUND',
    );
    expectError(
      await workPut(linguist, `/transcripts/${transcript.transcript.id}/segments`, {
        base_version: transcript.transcript.base_version,
        segments: [],
      }),
      404,
      'NOT_FOUND',
    );
  });
});

describe('staff-only steps (POST /admin/tasks/{id}/status)', () => {
  it('lets staff approve intake_check, qa_review and deliver directly, not linguist steps', async () => {
    const order = await workOrder(client.id, linguist.id, { intake: 'queued' });
    expectError(
      await adminPost(taskStaff, `/tasks/${order.taskId}/status`, { to: 'approved' }),
      409,
      'INVALID_STATUS_TRANSITION',
    );
    const res = await adminPost(taskStaff, `/tasks/${order.intakeId}/status`, {
      to: 'approved',
      reason: 'Audio checked',
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ status: 'approved' });
    expect(res.body.approved_at).not.toBeNull();
    const history = await prisma.status_history.findFirstOrThrow({
      where: { entity_type: 'task', entity_id: order.intakeId },
    });
    expect(history).toMatchObject({ from_status: 'queued', to_status: 'approved' });
    expect(await auditCount(order.intakeId, 'task.status_change')).toBe(1);

    // in_progress -> approved for a staff step; a linguist step in progress cannot.
    await prisma.tasks.update({
      where: { id: order.proofreadId },
      data: { task_type: 'qa_review' },
    });
    await setTaskStatus(order.proofreadId, 'in_progress');
    expect(
      (await adminPost(taskStaff, `/tasks/${order.proofreadId}/status`, { to: 'approved' })).status,
    ).toBe(200);
    await setTaskStatus(order.taskId, 'in_progress');
    expectError(
      await adminPost(taskStaff, `/tasks/${order.taskId}/status`, { to: 'approved' }),
      409,
      'INVALID_STATUS_TRANSITION',
    );
  });
});

describe('starting work', () => {
  it('is refused until earlier steps are approved', async () => {
    const order = await workOrder(client.id, linguist.id, { intake: 'queued' });
    const detail = await workGet(linguist, `/tasks/${order.taskId}`);
    expect(detail.body.readiness).toEqual({
      ready: false,
      waiting_for: [expect.objectContaining({ task_type: 'intake_check', status: 'queued' })],
    });
    const refused = expectError(
      await workPost(linguist, `/tasks/${order.taskId}/start`),
      409,
      'TASK_BLOCKED',
    );
    expect(refused.details).toMatchObject({
      legacy_code: 'TASK_NOT_READY',
      task_id: order.taskId,
      waiting_for: [{ task_type: 'intake_check' }],
      blocked_by: [expect.objectContaining({ task_type: 'intake_check' })],
    });
    expect(await statusOf('service_requests', order.requestId)).toBe('queued');
  });

  it('first start moves the request and project to in_progress and tells the client once', async () => {
    const order = await workOrder(client.id, linguist.id, { proofreaderId: other.id });
    const res = await workPost(linguist, `/tasks/${order.taskId}/start`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ status: 'in_progress', request: { status: 'in_progress' } });
    expect(res.body.started_at).not.toBeNull();
    expect(await statusOf('service_requests', order.requestId)).toBe('in_progress');
    expect(await statusOf('projects', order.projectId)).toBe('in_progress');
    const history = await prisma.status_history.findMany({
      where: { entity_id: { in: [order.taskId, order.requestId, order.projectId] } },
      select: { entity_type: true, to_status: true },
    });
    expect(history).toEqual(
      expect.arrayContaining([
        { entity_type: 'task', to_status: 'in_progress' },
        { entity_type: 'service_request', to_status: 'in_progress' },
        { entity_type: 'project', to_status: 'in_progress' },
      ]),
    );
    expect(await auditCount(order.taskId, 'task.start')).toBe(1);
    expectError(
      await workPost(linguist, `/tasks/${order.taskId}/start`),
      409,
      'INVALID_STATUS_TRANSITION',
    );

    // Later starts on the same request do not move anything or tell the client again.
    await setTaskStatus(order.taskId, 'approved');
    expect((await workPost(other, `/tasks/${order.proofreadId}/start`)).status).toBe(200);
    await notificationsSettled();
    expect(await notificationsFor(client.id, 'work_started', order.requestId)).toBe(1);

    // A paused order cannot be started.
    const paused = await workOrder(client.id, linguist.id);
    await prisma.service_requests.update({
      where: { id: paused.requestId },
      data: { status: 'on_hold' },
    });
    expectError(
      await workPost(linguist, `/tasks/${paused.taskId}/start`),
      409,
      'REQUEST_NOT_ACTIVE',
    );
  });

  it('restarts a returned task, keeping its first start time', async () => {
    const order = await workOrder(client.id, linguist.id);
    const firstStart = new Date('2026-11-01T08:00:00Z');
    await prisma.tasks.update({
      where: { id: order.taskId },
      data: { status: 'returned', started_at: firstStart },
    });
    const res = await workPost(linguist, `/tasks/${order.taskId}/start`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(new Date(res.body.started_at as string)).toEqual(firstStart);
    expectError(
      await workPost(linguist, `/tasks/${order.taskId}/start`, { now: true }),
      400,
      'VALIDATION_ERROR',
    );
  });
});

describe('submitting', () => {
  it('runs the automatic checks: blocking only for rules in quality.checks.block_submit', async () => {
    const reviewer = await staffWith(['quality:review']);
    const order = await workOrder(client.id, linguist.id);
    await workPost(linguist, `/tasks/${order.taskId}/start`);

    const none = expectError(
      await workPost(linguist, `/tasks/${order.taskId}/submit`),
      422,
      'SUBMIT_CHECKS_FAILED',
    );
    expect(none.details).toMatchObject({ errors: [{ code: 'NO_TRANSCRIPT' }] });

    const t = await openTranscript(linguist, order.taskId);
    const tid = t.transcript.id;
    const a = (await workPost(linguist, `/transcripts/${tid}/speakers`, { label: 'S1' })).body as {
      id: string;
    };
    await workPost(linguist, `/transcripts/${tid}/speakers`, { label: 'S2' });
    const saved = await workPut(linguist, `/transcripts/${tid}/segments`, {
      base_version: t.transcript.base_version,
      segments: [
        seg(0, 1000, '  ', { speaker_id: a.id }),
        seg(1000, 2000, 'Moni nonse', { is_unclear: true, speaker_id: a.id }),
        seg(2000, 3000, 'Zikomo'),
        seg(3000, 700_000, 'Too long', { speaker_id: a.id }),
      ],
    });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    await setSetting('quality.checks.block_submit', true);
    const failed = expectError(
      await workPost(linguist, `/tasks/${order.taskId}/submit`),
      422,
      'SUBMIT_CHECKS_FAILED',
    );
    await clearSetting('quality.checks.block_submit');
    const codes = rowsOf<{ code: string; seq?: number }>(
      (failed.details as { errors: unknown }).errors,
    ).map((e) => `${e.code}:${e.seq ?? ''}`);
    expect(codes.sort()).toEqual(
      [
        'BEYOND_MEDIA_END:4',
        'EMPTY_TEXT:1',
        'MISSING_SPEAKER:3',
        'UNCLEAR_WITHOUT_MARKER:2',
      ].sort(),
    );

    // Fix everything but cover only 10 seconds of 600: a warning, not an error.
    const fixed = await workPut(linguist, `/transcripts/${tid}/segments`, {
      base_version: saved.body.transcript.base_version,
      segments: [
        seg(0, 5000, 'Moni nonse [unclear]', { is_unclear: true, speaker_id: a.id }),
        seg(5000, 10_000, 'Zikomo kwambiri', { speaker_id: a.id }),
      ],
    });
    expect(fixed.status, JSON.stringify(fixed.body)).toBe(200);
    const res = await workPost(linguist, `/tasks/${order.taskId}/submit`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.status).toBe('submitted');
    expect(res.body.submitted_at).not.toBeNull();
    expect(rowsOf<{ code: string }>(res.body.warnings).map((w) => w.code)).toEqual([
      'LOW_COVERAGE',
    ]);
    const history = await prisma.status_history.findFirst({
      where: { entity_type: 'task', entity_id: order.taskId, to_status: 'submitted' },
    });
    expect(history).not.toBeNull();
    await notificationsSettled();
    expect(await notificationsFor(reviewer.id, 'task_submitted', order.taskId)).toBe(1);

    expectError(
      await workPost(linguist, `/tasks/${order.taskId}/submit`),
      409,
      'INVALID_STATUS_TRANSITION',
    );
    // Submitted: the transcript can no longer be changed.
    expectError(
      await workPut(linguist, `/transcripts/${tid}/segments`, {
        base_version: fixed.body.transcript.base_version,
        segments: [],
      }),
      409,
      'TASK_NOT_EDITABLE',
    );
  });

  it('submits empty segments and missing speakers as warnings; the reviewer sees the same list', async () => {
    const reviewer = await staffWith(['quality:review']);
    const order = await workOrder(client.id, linguist.id);
    await workPost(linguist, `/tasks/${order.taskId}/start`);
    const t = await openTranscript(linguist, order.taskId);
    const tid = t.transcript.id;
    const a = (await workPost(linguist, `/transcripts/${tid}/speakers`, { label: 'S1' })).body as {
      id: string;
    };
    await workPost(linguist, `/transcripts/${tid}/speakers`, { label: 'S2' });
    const saved = await workPut(linguist, `/transcripts/${tid}/segments`, {
      base_version: t.transcript.base_version,
      segments: [seg(0, 1000, '  ', { speaker_id: a.id }), seg(1000, 2000, 'Zikomo')],
    });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    const res = await workPost(linguist, `/tasks/${order.taskId}/submit`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const codes = rowsOf<{ code: string; seq?: number }>(res.body.warnings).map(
      (w) => `${w.code}:${w.seq ?? ''}`,
    );
    expect(codes).toEqual(expect.arrayContaining(['EMPTY_TEXT:1', 'MISSING_SPEAKER:2']));
    const work = await adminGet(reviewer, `/tasks/${order.taskId}/work`);
    expect(work.status, JSON.stringify(work.body)).toBe(200);
    expect(work.body.warnings_source).toBe('submission');
    expect(work.body.warnings).toEqual(res.body.warnings);
    expect(work.body.checks.empty.count).toBe(1);
  });

  it('submits tasks without a transcript (translation) with no checks', async () => {
    const translator = await linguistWith([{ service: 'translation', language: 'en' }]);
    const order = await workOrder(client.id, translator.id, { service: 'translation' });
    expectError(
      await workGet(translator, `/tasks/${order.taskId}/transcript`),
      409,
      'TRANSCRIPT_NOT_AVAILABLE',
    );
    await workPost(translator, `/tasks/${order.taskId}/start`);
    const res = await workPost(translator, `/tasks/${order.taskId}/submit`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ status: 'submitted', warnings: [] });
  });
});

describe('dashboard, list, detail, files, brief and profile', () => {
  it('counts open work and filters the list', async () => {
    const me = await linguistWith([{ service: 'transcription', language: 'ny' }]);
    // Just before the end of today in Malawi (UTC+2): due today, not overdue.
    const malawiDate = new Date(Date.now() + 2 * 3600_000).toISOString().slice(0, 10);
    const endOfToday = new Date(
      new Date(`${malawiDate}T00:00:00+02:00`).getTime() + 86_400_000 - 60_000,
    );
    const today = await workOrder(client.id, me.id, { dueAt: endOfToday });
    const late = await workOrder(client.id, me.id, {
      dueAt: new Date(Date.now() - 3 * 86_400_000),
    });
    const done = await workOrder(client.id, me.id);
    await setTaskStatus(done.taskId, 'submitted');

    const dash = await workGet(me, '/dashboard');
    expect(dash.status, JSON.stringify(dash.body)).toBe(200);
    expect(dash.body).toMatchObject({
      open_tasks: 2,
      due_today: 1,
      overdue: 1,
      awaiting_review: 1,
      earnings: { this_month: '0.00', available: false },
      quality_score: null,
    });
    expect(idsOf(dash.body.next_tasks)).toEqual([late.taskId, today.taskId]);

    expect(idsOf((await workGet(me, '/tasks?due=overdue')).body.results)).toEqual([late.taskId]);
    expect(idsOf((await workGet(me, '/tasks?due=today')).body.results)).toEqual([today.taskId]);
    expect(idsOf((await workGet(me, '/tasks?status=submitted')).body.results)).toEqual([
      done.taskId,
    ]);
    expect((await workGet(me, '/tasks?service=translation')).body.count).toBe(0);
    expect((await workGet(me, '/tasks?service=transcription&page_size=1')).body).toMatchObject({
      count: 3,
      next: expect.stringContaining('page=2'),
    });
    for (const q of ['status=cancelled', 'due=tomorrow', 'sort=pay', 'assignee=me']) {
      expectError(await workGet(me, `/tasks?${q}`), 400, 'VALIDATION_ERROR');
    }

    const detail = await workGet(me, `/tasks/${today.taskId}`);
    expect(detail.body).toMatchObject({
      task_type: 'transcribe',
      instructions: 'Transcribe the interview.',
      readiness: { ready: true, waiting_for: [] },
      files: [{ id: today.fileId, name: 'interview.mp3', duration_seconds: 600 }],
      deadline: { task_due_at: endOfToday.toISOString() },
      has_transcript: true,
      has_subtitles: false,
    });
  });

  it('gives signed file links (audited) and the brief with glossary and style guide', async () => {
    const order = await workOrder(client.id, linguist.id);
    const files = await workGet(linguist, `/tasks/${order.taskId}/files`);
    expect(files.status, JSON.stringify(files.body)).toBe(200);
    expect(files.body.results).toEqual([
      expect.objectContaining({
        id: order.fileId,
        download: expect.objectContaining({
          url: expect.any(String),
          expires_in: expect.any(Number),
        }),
      }),
    ]);
    expect(await auditCount(order.fileId, 'file.download')).toBe(1);

    const ny = await prisma.languages.findUniqueOrThrow({ where: { code: 'ny' } });
    const glossary = await prisma.glossaries.create({
      data: {
        name: `Health terms ${order.taskId.slice(0, 6)}`,
        source_language_id: ny.id,
        glossary_terms: { create: [{ source_term: 'chipatala', target_term: 'hospital' }] },
      },
    });
    const guide = await prisma.style_guides.create({
      data: { title: `Transcription rules ${order.taskId.slice(0, 6)}`, content: 'Use [unclear].' },
    });
    const brief = await workGet(linguist, `/tasks/${order.taskId}/brief`);
    expect(brief.status, JSON.stringify(brief.body)).toBe(200);
    expect(brief.body.instructions).toBe('Transcribe the interview.');
    expect(brief.body.glossaries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: glossary.id,
          terms: [expect.objectContaining({ source_term: 'chipatala', target_term: 'hospital' })],
        }),
      ]),
    );
    expect(idsOf(brief.body.style_guides)).toContain(guide.id);
    await prisma.glossaries.delete({ where: { id: glossary.id } });
    await prisma.style_guides.delete({ where: { id: guide.id } });
  });

  it('shows the profile and changes only the bio', async () => {
    const me = await linguistWith([{ service: 'transcription', language: 'ny', level: 'senior' }]);
    const profile = await workGet(me, '/profile');
    expect(profile.status, JSON.stringify(profile.body)).toBe(200);
    expect(profile.body).toMatchObject({
      user: { id: me.id, email: me.email },
      tier: 'standard',
      quality_score: null,
      skills: [{ service: { code: 'transcription' }, language: { code: 'ny' }, level: 'senior' }],
    });
    const text = JSON.stringify(profile.body);
    for (const secret of ['password_hash', 'two_factor', 'google_sub', 'rate_override']) {
      expect(text).not.toContain(secret);
    }
    const res = await workPatch(me, '/profile', { bio: 'Chichewa transcriber, Lilongwe' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.bio).toBe('Chichewa transcriber, Lilongwe');
    expect(await auditCount(me.id, 'linguist.profile_update')).toBe(1);
    for (const body of [{ tier: 'senior' }, { availability: 'available' }, { skills: [] }, {}]) {
      expectError(await workPatch(me, '/profile', body), 400, 'VALIDATION_ERROR');
    }
  });
});

describe('GET /work/tasks order (Prompt B8)', () => {
  it('lists the newest assigned first by default; due_at_asc sorts by deadline; each task has its project', async () => {
    const me = await linguistWith([{ service: 'transcription', language: 'ny' }]);
    const HOUR = 3_600_000;
    const now = Date.now();
    // Assigned oldest to newest; due dates in the other order, one without.
    const a = await workOrder(client.id, me.id, { dueAt: new Date(now + 1 * HOUR) });
    const b = await workOrder(client.id, me.id, { dueAt: null });
    const c = await workOrder(client.id, me.id, { dueAt: new Date(now + 3 * HOUR) });
    for (const [order, hoursAgo] of [
      [a, 3],
      [b, 2],
      [c, 1],
    ] as const) {
      await prisma.tasks.update({
        where: { id: order.taskId },
        data: { assigned_at: new Date(now - hoursAgo * HOUR) },
      });
    }

    const list = await workGet(me, '/tasks');
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    expect(idsOf(list.body.results)).toEqual([c.taskId, b.taskId, a.taskId]);
    expect(idsOf((await workGet(me, '/tasks?sort=assigned_at_desc')).body.results)).toEqual([
      c.taskId,
      b.taskId,
      a.taskId,
    ]);
    // Soonest deadline first, no deadline last.
    expect(idsOf((await workGet(me, '/tasks?sort=due_at_asc')).body.results)).toEqual([
      a.taskId,
      c.taskId,
      b.taskId,
    ]);
    const first = rowsOf<{ project: { id: string; reference: string } }>(list.body.results)[0];
    expect(first.project).toMatchObject({ id: c.projectId, reference: expect.any(String) });

    expectError(await workGet(me, '/tasks?sort=newest'), 400, 'VALIDATION_ERROR');
  });
});
