import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedNotificationTemplates } from '../../../../prisma/notification-templates.js';
import {
  adminDelete,
  adminGet,
  adminPatch,
  adminPost,
  assignOfficer,
  idsOf,
  rowsOf,
  staffWith,
} from '../../../../tests/helpers/admin.js';
import { expectError } from '../../../../tests/helpers/auth.js';
import {
  clearSetting,
  linguistWith,
  PIPELINES,
  queuedRequest,
  setSetting,
  type SeededService,
} from '../../../../tests/helpers/linguists.js';
import { newClient, type Client } from '../../../../tests/helpers/projects.js';
import { auditCount, type SignedInUser } from '../../../../tests/helpers/staff.js';
import { prisma } from '../../../lib/prisma.js';
import { notificationsSettled } from '../../../services/notification.service.js';
import { isTaskReady } from '../../../services/status-machine.js';
import { spreadDueDates } from './tasks.service.js';

const ALL = ['tasks:view', 'tasks:create', 'tasks:edit', 'tasks:assign'];
const DAY = 86_400_000;

let admin: SignedInUser;
let viewer: SignedInUser;
let client: Client;

beforeAll(async () => {
  await seedNotificationTemplates(prisma);
  [admin, viewer, client] = await Promise.all([
    staffWith(ALL),
    staffWith(['tasks:view']),
    newClient(),
  ]);
});
afterAll(async () => {
  await clearSetting('tasks.pipeline.transcription');
  await clearSetting('pay.default_rate.transcription');
  await notificationsSettled();
  await prisma.$disconnect();
});

type Task = {
  id: string;
  task_type: string;
  sequence: number;
  status: string;
  due_at: string | null;
};

async function generated(service: SeededService = 'transcription', options = {}) {
  const request = await queuedRequest(client.id, service, options);
  const res = await adminPost(admin, `/requests/${request.requestId}/generate-tasks`);
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  const tasks = rowsOf<Task>(res.body.results);
  const byType = (type: string) => tasks.find((t) => t.task_type === type)!;
  return { ...request, tasks, byType };
}

const setStatus = (taskId: string, status: string) =>
  prisma.tasks.update({ where: { id: taskId }, data: { status } });

describe('generating tasks', () => {
  it.each(Object.keys(PIPELINES) as SeededService[])('creates the %s pipeline', async (service) => {
    const { requestId, tasks } = await generated(service);
    expect(tasks.map((t) => t.task_type)).toEqual(PIPELINES[service]);
    expect(tasks.map((t) => t.sequence)).toEqual(tasks.map((_, i) => i + 1));
    expect(tasks.every((t) => t.status === 'queued' && t.due_at === null)).toBe(true);
    const rows = await prisma.tasks.findMany({ where: { service_request_id: requestId } });
    expect(rows.every((r) => r.currency === 'MWK' && r.assignee_id === null)).toBe(true);
    expect(
      rows
        .filter((r) => r.pay_unit === null)
        .map((r) => r.task_type)
        .sort(),
    ).toEqual(['deliver', 'intake_check', 'qa_review']);
    expect(await auditCount(requestId, 'task.generate')).toBe(1);
  });

  it('refuses a second generation, and requests that are not queued', async () => {
    const { requestId, tasks } = await generated();
    expectError(
      await adminPost(admin, `/requests/${requestId}/generate-tasks`),
      409,
      'TASKS_EXIST',
    );
    // Once every task is cancelled, tasks can be generated again.
    await prisma.tasks.updateMany({
      where: { id: { in: tasks.map((t) => t.id) } },
      data: { status: 'cancelled' },
    });
    expect((await adminPost(admin, `/requests/${requestId}/generate-tasks`)).status).toBe(201);

    const unpaid = await queuedRequest(client.id, 'transcription', { status: 'awaiting_payment' });
    expectError(
      await adminPost(admin, `/requests/${unpaid.requestId}/generate-tasks`),
      409,
      'REQUEST_NOT_READY_FOR_TASKS',
    );
    expectError(
      await adminPost(admin, `/requests/${randomUUID()}/generate-tasks`),
      404,
      'NOT_FOUND',
    );
    expectError(
      await adminPost(admin, `/requests/${requestId}/generate-tasks`, { force: true }),
      400,
      'VALIDATION_ERROR',
    );
    expectError(
      await adminPost(viewer, `/requests/${requestId}/generate-tasks`),
      403,
      'PERMISSION_DENIED',
    );
  });

  it('spreads due dates back from the request deadline', async () => {
    const dueAt = new Date(Date.now() + 10 * DAY);
    const before = Date.now();
    const { tasks } = await generated('transcription', { dueAt });
    const due = tasks.map((t) => new Date(t.due_at!).getTime());
    expect(due.at(-1)).toBe(dueAt.getTime());
    for (let i = 1; i < due.length; i += 1) expect(due[i]).toBeGreaterThan(due[i - 1]);
    // Task 1 of 5 is due a fifth of the way (2 days from now).
    expect(Math.abs(due[0] - (before + 2 * DAY))).toBeLessThan(60_000);

    const past = new Date(Date.now() - DAY);
    expect(spreadDueDates(3, past).map((d) => d!.getTime())).toEqual([
      past.getTime(),
      past.getTime(),
      past.getTime(),
    ]);
    expect(spreadDueDates(2, null)).toEqual([null, null]);
  });

  it('uses a valid pipeline setting and ignores an invalid one', async () => {
    try {
      await setSetting('tasks.pipeline.transcription', [
        { task_type: 'transcribe', instructions: 'Verbatim, please' },
        { task_type: 'deliver' },
      ]);
      const custom = await generated();
      expect(custom.tasks.map((t) => t.task_type)).toEqual(['transcribe', 'deliver']);
      expect(
        (await prisma.tasks.findUniqueOrThrow({ where: { id: custom.tasks[0].id } })).instructions,
      ).toBe('Verbatim, please');

      await setSetting('tasks.pipeline.transcription', [{ task_type: 'dance' }]);
      expect((await generated()).tasks).toHaveLength(5);
    } finally {
      await clearSetting('tasks.pipeline.transcription');
    }
  });

  it('adds a single task after the last one', async () => {
    const { requestId } = await generated();
    const res = await adminPost(admin, `/requests/${requestId}/tasks`, {
      task_type: 'proofread',
      instructions: 'Second proofread',
      due_at: '2031-01-10T12:00:00+02:00',
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toMatchObject({ task_type: 'proofread', sequence: 6, status: 'queued' });
    expect(await auditCount(res.body.id as string, 'task.create')).toBe(1);
    expectError(
      await adminPost(admin, `/requests/${requestId}/tasks`, { task_type: 'sing' }),
      400,
      'VALIDATION_ERROR',
    );
  });
});

describe('assigning', () => {
  it('matches the skill to the service and the right language', async () => {
    const { byType } = await generated('translation');
    const translate = byType('translate');
    const proofread = byType('proofread');
    // Translation is ny -> en: translate needs the target (en), proofread the source (ny).
    const sourceOnly = await linguistWith([{ service: 'translation', language: 'ny' }]);
    const targetOnly = await linguistWith([{ service: 'translation', language: 'en' }]);
    const otherService = await linguistWith([{ service: 'transcription', language: 'en' }]);

    for (const who of [sourceOnly, otherService]) {
      const err = expectError(
        await adminPost(admin, `/tasks/${translate.id}/assign`, { assignee_id: who.id }),
        409,
        'ASSIGNEE_NOT_ELIGIBLE',
      );
      expect(err.details).toMatchObject({ reason: 'no_skill' });
    }
    const ok = await adminPost(admin, `/tasks/${translate.id}/assign`, {
      assignee_id: targetOnly.id,
    });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.assignee).toMatchObject({ id: targetOnly.id });
    // No skill rate and no default rate setting: assigned, with a warning.
    expect(rowsOf<{ code: string }>(ok.body.warnings).map((w) => w.code)).toEqual(['NO_PAY_RATE']);
    expect(ok.body.assigned_at).not.toBeNull();
    expect(
      (await adminPost(admin, `/tasks/${proofread.id}/assign`, { assignee_id: sourceOnly.id }))
        .status,
    ).toBe(200);
    expect(await auditCount(translate.id, 'task.assign')).toBe(1);
    expectError(
      await adminPost(admin, `/tasks/${translate.id}/assign`, { assignee_id: sourceOnly.id }),
      409,
      'TASK_ALREADY_ASSIGNED',
    );
  });

  it('refuses "away", warns when "busy", and needs an NDA for confidential projects', async () => {
    const { byType } = await generated('transcription', { confidential: true });
    const transcribe = byType('transcribe');
    const skill = [{ service: 'transcription' as const, language: 'ny' }];
    const away = await linguistWith(skill, { availability: 'away', ndaSigned: true });
    const noNda = await linguistWith(skill);
    const busy = await linguistWith(skill, { availability: 'busy', ndaSigned: true });

    expectError(
      await adminPost(admin, `/tasks/${transcribe.id}/assign`, { assignee_id: away.id }),
      409,
      'LINGUIST_UNAVAILABLE',
    );
    expectError(
      await adminPost(admin, `/tasks/${transcribe.id}/assign`, { assignee_id: noNda.id }),
      409,
      'NDA_REQUIRED',
    );
    const res = await adminPost(admin, `/tasks/${transcribe.id}/assign`, { assignee_id: busy.id });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(rowsOf<{ code: string }>(res.body.warnings).map((w) => w.code)).toContain(
      'LINGUIST_BUSY',
    );
  });

  it('gives staff-only task types to staff who can work on tasks', async () => {
    const { byType } = await generated();
    const intake = byType('intake_check');
    const linguist = await linguistWith([{ service: 'transcription', language: 'ny' }]);
    const noTasks = await staffWith(['requests:view']);
    const worker = await staffWith(['tasks:work']);
    expectError(
      await adminPost(admin, `/tasks/${intake.id}/assign`, { assignee_id: linguist.id }),
      409,
      'ASSIGNEE_NOT_ELIGIBLE',
    );
    const missing = expectError(
      await adminPost(admin, `/tasks/${intake.id}/assign`, { assignee_id: noTasks.id }),
      409,
      'ASSIGNEE_NOT_ELIGIBLE',
    );
    expect(missing.details).toMatchObject({ reason: 'missing_permission' });
    const res = await adminPost(admin, `/tasks/${intake.id}/assign`, { assignee_id: worker.id });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.pay).toMatchObject({ rate: null, amount: null });
    // A staff member cannot take linguist work.
    expectError(
      await adminPost(admin, `/tasks/${byType('transcribe').id}/assign`, {
        assignee_id: worker.id,
      }),
      409,
      'ASSIGNEE_NOT_ELIGIBLE',
    );
    expectError(
      await adminPost(viewer, `/tasks/${intake.id}/assign`, { assignee_id: worker.id }),
      403,
      'PERMISSION_DENIED',
    );
  });

  it('calculates pay from the skill rate or the default rate setting', async () => {
    const { byType } = await generated();
    const withRate = await linguistWith([
      { service: 'transcription', language: 'ny', rate: '12.5' },
    ]);
    const noRate = await linguistWith([{ service: 'transcription', language: 'ny' }]);

    const skillPay = await adminPost(admin, `/tasks/${byType('transcribe').id}/assign`, {
      assignee_id: withRate.id,
    });
    expect(skillPay.body.pay).toEqual({
      unit: 'audio_minute',
      rate: '12.50',
      amount: '125.00',
      currency: 'MWK',
      rate_missing: false,
    });

    await clearSetting('pay.default_rate.transcription');
    const none = await adminPost(admin, `/tasks/${byType('proofread').id}/assign`, {
      assignee_id: noRate.id,
    });
    expect(none.body.pay).toMatchObject({ rate: null, amount: null });
    expect(rowsOf<{ code: string }>(none.body.warnings).map((w) => w.code)).toEqual([
      'NO_PAY_RATE',
    ]);

    try {
      await setSetting('pay.default_rate.transcription', '8.25');
      const second = await generated();
      const res = await adminPost(admin, `/tasks/${second.byType('proofread').id}/assign`, {
        assignee_id: noRate.id,
      });
      expect(res.body.pay).toMatchObject({ rate: '8.25', amount: '82.50' });
    } finally {
      await clearSetting('pay.default_rate.transcription');
    }

    // PATCH recalculates pay_amount = rate x request quantity.
    const patched = await adminPatch(admin, `/tasks/${byType('proofread').id}`, {
      pay_rate: '9.1234',
      due_at: '2031-02-01T09:00:00+02:00',
      instructions: 'Check names',
    });
    expect(patched.status, JSON.stringify(patched.body)).toBe(200);
    expect(patched.body.pay).toMatchObject({ rate: '9.1234', amount: '91.23' });
    expect(await auditCount(byType('proofread').id, 'task.update')).toBe(1);
  });

  it('reassigns: work in progress goes back to queued and both people are told', async () => {
    const { byType } = await generated();
    const task = byType('transcribe');
    const first = await linguistWith([{ service: 'transcription', language: 'ny' }]);
    const second = await linguistWith([{ service: 'transcription', language: 'ny' }]);
    await adminPost(admin, `/tasks/${task.id}/assign`, { assignee_id: first.id });
    await prisma.tasks.update({
      where: { id: task.id },
      data: { status: 'in_progress', started_at: new Date() },
    });

    expectError(
      await adminPost(admin, `/tasks/${task.id}/reassign`, { assignee_id: second.id }),
      400,
      'VALIDATION_ERROR',
    );
    const res = await adminPost(admin, `/tasks/${task.id}/reassign`, {
      assignee_id: second.id,
      reason: 'First linguist is ill',
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({
      status: 'queued',
      assignee: { id: second.id },
      started_at: null,
    });
    const history = await prisma.status_history.findFirstOrThrow({
      where: { entity_type: 'task', entity_id: task.id },
    });
    expect(history).toMatchObject({
      from_status: 'in_progress',
      to_status: 'queued',
      reason: 'First linguist is ill',
    });
    await notificationsSettled();
    const notes = await prisma.notifications.findMany({
      where: { entity_id: task.id },
      select: { user_id: true, event_type: true },
    });
    expect(notes).toEqual(
      expect.arrayContaining([
        { user_id: first.id, event_type: 'task_assigned' },
        { user_id: second.id, event_type: 'task_assigned' },
        { user_id: first.id, event_type: 'task_unassigned' },
      ]),
    );
    expect(await auditCount(task.id, 'task.reassign')).toBe(1);

    const unassigned = byType('proofread');
    expectError(
      await adminPost(admin, `/tasks/${unassigned.id}/reassign`, {
        assignee_id: first.id,
        reason: 'x',
      }),
      409,
      'TASK_NOT_ASSIGNED',
    );
  });

  it('notifies the new assignee by email and in the app', async () => {
    const { byType } = await generated();
    const linguist = await linguistWith([{ service: 'transcription', language: 'ny' }]);
    await adminPost(admin, `/tasks/${byType('transcribe').id}/assign`, {
      assignee_id: linguist.id,
    });
    await notificationsSettled();
    const note = await prisma.notifications.findFirstOrThrow({
      where: { user_id: linguist.id, event_type: 'task_assigned' },
    });
    expect(note.title).toBe('New task assigned to you');
    expect(note.body).toContain('TSK');
    expect(
      await prisma.notification_deliveries.count({
        where: { notification_id: note.id, channel: 'email' },
      }),
    ).toBe(1);
  });
});

describe('status and cancelling', () => {
  it('approves or returns submitted work; illegal moves are refused', async () => {
    const { byType } = await generated();
    const task = byType('transcribe');
    expectError(
      await adminPost(admin, `/tasks/${task.id}/status`, { to: 'approved' }),
      409,
      'INVALID_STATUS_TRANSITION',
    );
    await setStatus(task.id, 'submitted');
    expectError(
      await adminPost(admin, `/tasks/${task.id}/status`, { to: 'returned' }),
      400,
      'VALIDATION_ERROR',
    );
    const returned = await adminPost(admin, `/tasks/${task.id}/status`, {
      to: 'returned',
      reason: 'Missing the second speaker',
    });
    expect(returned.status, JSON.stringify(returned.body)).toBe(200);
    expect(returned.body.status).toBe('returned');
    // returned -> in_progress is the linguist's move (workspace step), not staff's.
    expectError(
      await adminPost(admin, `/tasks/${task.id}/status`, { to: 'approved' }),
      409,
      'INVALID_STATUS_TRANSITION',
    );

    await setStatus(task.id, 'submitted');
    const approved = await adminPost(admin, `/tasks/${task.id}/status`, { to: 'approved' });
    expect(approved.body.status).toBe('approved');
    expect(approved.body.approved_at).not.toBeNull();
    const history = await prisma.status_history.findMany({
      where: { entity_type: 'task', entity_id: task.id },
      orderBy: { id: 'asc' },
    });
    expect(history.map((h) => h.to_status)).toEqual(['returned', 'approved']);
    expectError(
      await adminPatch(admin, `/tasks/${task.id}`, { instructions: 'x' }),
      409,
      'TASK_NOT_EDITABLE',
    );
    expectError(
      await adminPost(admin, `/tasks/${task.id}/status`, { to: 'in_progress' }),
      400,
      'VALIDATION_ERROR',
    );
    expectError(
      await adminPost(viewer, `/tasks/${task.id}/status`, { to: 'approved' }),
      403,
      'PERMISSION_DENIED',
    );
  });

  it('cancels only before work has started', async () => {
    const { byType } = await generated();
    const queued = byType('proofread');
    const res = await adminDelete(admin, `/tasks/${queued.id}`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.status).toBe('cancelled');
    const history = await prisma.status_history.findFirstOrThrow({
      where: { entity_type: 'task', entity_id: queued.id },
    });
    expect(history).toMatchObject({ to_status: 'cancelled', reason: 'Cancelled by staff' });
    expect(await auditCount(queued.id, 'task.cancel')).toBe(1);

    const started = byType('transcribe');
    await setStatus(started.id, 'in_progress');
    expectError(await adminDelete(admin, `/tasks/${started.id}`), 409, 'TASK_ALREADY_STARTED');
    expectError(await adminDelete(viewer, `/tasks/${started.id}`), 403, 'PERMISSION_DENIED');
  });
});

describe('listing and detail', () => {
  it('filters, searches and shows detail with the sequence', async () => {
    const { requestId, projectId, byType, tasks } = await generated('transcription', {
      dueAt: new Date(Date.now() + 5 * DAY),
    });
    const list = await adminGet(viewer, `/tasks?request=${requestId}&sort=due_at`);
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    expect(idsOf(list.body.results)).toEqual(tasks.map((t) => t.id));
    expect(list.body.results[0]).toMatchObject({
      request: { id: requestId, service: { code: 'transcription' } },
      project: { id: projectId },
      assignee: null,
      staff_only: true,
    });
    expect(
      idsOf(
        (await adminGet(viewer, `/tasks?project=${projectId}&task_type=proofread`)).body.results,
      ),
    ).toEqual([byType('proofread').id]);
    expect(
      (await adminGet(viewer, `/tasks?request=${requestId}&assignee=none&status=queued`)).body
        .count,
    ).toBe(5);
    const reference = (
      await prisma.tasks.findUniqueOrThrow({ where: { id: byType('qa_review').id } })
    ).reference;
    expect(idsOf((await adminGet(viewer, `/tasks?q=${reference}`)).body.results)).toEqual([
      byType('qa_review').id,
    ]);

    await prisma.tasks.update({
      where: { id: byType('transcribe').id },
      data: { due_at: new Date(Date.now() - DAY) },
    });
    expect(
      idsOf((await adminGet(viewer, `/tasks?request=${requestId}&overdue=true`)).body.results),
    ).toEqual([byType('transcribe').id]);

    const detail = await adminGet(viewer, `/tasks/${byType('proofread').id}`);
    expect(detail.status, JSON.stringify(detail.body)).toBe(200);
    expect(detail.body).toMatchObject({
      task_type: 'proofread',
      is_ready: false,
      file: { name: 'interview.mp3', duration_seconds: 600 },
      request: { id: requestId, source_language: 'ny', quantity: '10' },
      project: { id: projectId, client: { id: client.id } },
      history: [],
    });
    expect(
      rowsOf<{ task_type: string }>(detail.body.sequence_tasks).map((t) => t.task_type),
    ).toEqual(PIPELINES.transcription);
    expect(JSON.stringify(detail.body)).not.toContain('storage_key');

    for (const q of ['status=lost', 'task_type=sing', 'overdue=yes', 'sort=title']) {
      expectError(await adminGet(viewer, `/tasks?${q}`), 400, 'VALIDATION_ERROR');
    }
    expectError(await adminGet(viewer, `/tasks/${randomUUID()}`), 404, 'NOT_FOUND');
  });

  it('isTaskReady needs every earlier task approved', () => {
    const tasks = [
      { id: 'a', sequence: 1, status: 'approved' },
      { id: 'b', sequence: 2, status: 'cancelled' },
      { id: 'c', sequence: 3, status: 'queued' },
      { id: 'd', sequence: 4, status: 'queued' },
    ];
    expect(isTaskReady(tasks[2], tasks)).toBe(true);
    expect(isTaskReady(tasks[3], tasks)).toBe(false);
  });
});

describe('scope own', () => {
  it('shows an officer the tasks of projects assigned to them or where they have a task', async () => {
    const own = await staffWith(ALL, 'own');
    const { requestId, projectId, byType } = await generated();
    expect((await adminGet(own, `/tasks?request=${requestId}`)).body.count).toBe(0);
    expectError(await adminGet(own, `/tasks/${byType('transcribe').id}`), 404, 'NOT_FOUND');
    expectError(await adminPost(own, `/requests/${requestId}/generate-tasks`), 404, 'NOT_FOUND');

    // A staff step assigned to them opens its project (Prompt B8): every task in it.
    await prisma.tasks.update({
      where: { id: byType('qa_review').id },
      data: { assignee_id: own.id },
    });
    expect((await adminGet(own, `/tasks?request=${requestId}`)).body.count).toBe(5);
    expect((await adminGet(own, `/tasks/${byType('transcribe').id}`)).status).toBe(200);

    // Without the step, being one of the project's officers does the same.
    await prisma.tasks.update({
      where: { id: byType('qa_review').id },
      data: { assignee_id: null },
    });
    expect((await adminGet(own, `/tasks?request=${requestId}`)).body.count).toBe(0);
    await assignOfficer(projectId, own.id);
    expect((await adminGet(own, `/tasks?request=${requestId}`)).body.count).toBe(5);
  });
});
