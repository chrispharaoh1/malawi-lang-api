import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedNotificationTemplates } from '../../../../prisma/notification-templates.js';
import {
  adminGet,
  adminPatch,
  adminPost,
  rowsOf,
  staffWith,
} from '../../../../tests/helpers/admin.js';
import { expectError } from '../../../../tests/helpers/auth.js';
import { clearSetting, linguistWith, setSetting } from '../../../../tests/helpers/linguists.js';
import { newClient, type Client } from '../../../../tests/helpers/projects.js';
import { auditCount, type SignedInUser } from '../../../../tests/helpers/staff.js';
import {
  openSubtitles,
  subtitleOrder,
  workGet,
  workPost,
  workPut,
} from '../../../../tests/helpers/work.js';
import { taskRatesSchema } from '../../../config/settings-registry.js';
import { prisma } from '../../../lib/prisma.js';
import { notificationsSettled } from '../../../services/notification.service.js';
import { taskBlockers } from '../../../services/status-machine.js';

/*
 * Prompt B4: pay-rate warnings, staff-step assignment and suggestions, blocked tasks and
 * finishing or skipping staff steps.
 */

const ALL = ['tasks:view', 'tasks:create', 'tasks:edit', 'tasks:assign', 'users:view'];

let admin: SignedInUser;
let viewer: SignedInUser;
let client: Client;
let subtitler: SignedInUser;

beforeAll(async () => {
  await seedNotificationTemplates(prisma);
  [admin, viewer, client, subtitler] = await Promise.all([
    staffWith(ALL),
    staffWith(['tasks:view']),
    newClient(),
    linguistWith([
      { service: 'subtitling', language: 'ny' },
      { service: 'subtitling', language: 'en' },
    ]),
  ]);
});
afterAll(async () => {
  await clearSetting('pay.task_rates.subtitling');
  await clearSetting('pay.default_rate.subtitling');
  await clearSetting('tasks.wait_for_staff_steps');
  await notificationsSettled();
  await prisma.$disconnect();
});

type Warning = {
  code: string;
  message: string;
  fix?: { method: string; path: string; field: string };
  settings?: string[];
};
type BlockedBy = {
  task_id: string;
  task_number: string;
  title: string;
  staff_step: boolean;
  status: string;
  assignee: { id: string } | null;
};

/** A subtitling order with intake queued, its proofread step unassigned. */
async function order() {
  const o = await subtitleOrder(client.id, subtitler.id, { intake: 'queued' });
  const reference = async (id: string) =>
    (await prisma.tasks.findUniqueOrThrow({ where: { id }, select: { reference: true } }))
      .reference;
  return { ...o, intakeRef: await reference(o.intakeId) };
}

describe('pay rate warning (problem 1)', () => {
  it('assigns with a NO_PAY_RATE warning and a fix, never an error status', async () => {
    await clearSetting('pay.task_rates.subtitling');
    await clearSetting('pay.default_rate.subtitling');
    const o = await order();
    const res = await adminPost(admin, `/tasks/${o.proofreadId}/assign`, {
      assignee_id: subtitler.id,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.assignee.id).toBe(subtitler.id);
    expect(res.body.pay).toMatchObject({ rate: null, rate_missing: true });
    const [warning] = rowsOf<Warning>(res.body.warnings);
    expect(warning).toMatchObject({
      code: 'NO_PAY_RATE',
      fix: { method: 'PATCH', path: `/admin/tasks/${o.proofreadId}`, field: 'pay_rate' },
      settings: ['pay.task_rates.subtitling', 'pay.default_rate.subtitling'],
    });

    // The fix: PATCH accepts pay_rate and currency and answers the updated task.
    const patched = await adminPatch(admin, `/tasks/${o.proofreadId}`, {
      pay_rate: '2.5',
      currency: 'USD',
    });
    expect(patched.status, JSON.stringify(patched.body)).toBe(200);
    // (subtitleOrder writes its tasks without a pay_unit.)
    expect(patched.body.pay).toEqual({
      unit: null,
      rate: '2.50',
      amount: '25.00',
      currency: 'USD',
      rate_missing: false,
    });
    expectError(
      await adminPatch(admin, `/tasks/${o.proofreadId}`, { currency: 'EUR' }),
      400,
      'VALIDATION_ERROR',
    );
    expectError(
      await adminPatch(viewer, `/tasks/${o.proofreadId}`, { pay_rate: '1' }),
      403,
      'PERMISSION_DENIED',
    );
  });

  it('takes the rate for the task type from pay.task_rates.<service> (MWK)', async () => {
    try {
      await setSetting('pay.task_rates.subtitling', { proofread: '250', transcribe: '600' });
      await setSetting('pay.default_rate.subtitling', '400');
      const o = await order();
      const res = await adminPost(admin, `/tasks/${o.proofreadId}/assign`, {
        assignee_id: subtitler.id,
      });
      expect(res.status).toBe(200);
      expect(res.body.warnings).toEqual([]);
      expect(res.body.pay).toMatchObject({ rate: '250.00', amount: '2500.00', currency: 'MWK' });

      // A type the per-type setting does not list falls back to pay.default_rate.<service>.
      await setSetting('pay.task_rates.subtitling', { transcribe: '600' });
      const other = await order();
      const fallback = await adminPost(admin, `/tasks/${other.proofreadId}/assign`, {
        assignee_id: subtitler.id,
      });
      expect(fallback.body.pay).toMatchObject({ rate: '400.00' });
    } finally {
      await clearSetting('pay.task_rates.subtitling');
      await clearSetting('pay.default_rate.subtitling');
    }
  });

  it('approving a linguist task without a rate is allowed, with the warning', async () => {
    const o = await order();
    await prisma.tasks.update({
      where: { id: o.transcribeId },
      data: { status: 'submitted', submitted_at: new Date() },
    });
    const res = await adminPost(admin, `/tasks/${o.transcribeId}/status`, { to: 'approved' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.status).toBe('approved');
    expect(rowsOf<Warning>(res.body.warnings).map((w) => w.code)).toEqual(['NO_PAY_RATE']);
  });

  it('pay.task_rates accepts only linguist task types and decimal rates', () => {
    expect(taskRatesSchema.safeParse({ transcribe: '600', proofread: 250 }).success).toBe(true);
    expect(taskRatesSchema.safeParse({ intake_check: '10' }).success).toBe(false);
    expect(taskRatesSchema.safeParse({ transcribe: '1.23456' }).success).toBe(false);
    expect(taskRatesSchema.safeParse({}).success).toBe(false);
  });
});

describe('staff steps: suggestions and assignment (problem 2)', () => {
  it('suggests staff for a staff step instead of VALIDATION_ERROR', async () => {
    const tag = randomUUID().slice(0, 8);
    const worker = await staffWith(['tasks:work']);
    const noTasks = await staffWith(['requests:view']);
    await prisma.users.update({
      where: { id: worker.id },
      data: { full_name: `Intake Officer ${tag}` },
    });
    const o = await order();

    const res = await adminGet(admin, `/linguists?suitable_for_task=${o.intakeId}&page_size=100`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const items = rowsOf<{ id: string; candidate_type: string; suitability: { rank: number } }>(
      res.body.results,
    );
    expect(items.every((i) => i.candidate_type === 'staff')).toBe(true);
    expect(items.map((i) => i.id)).not.toContain(subtitler.id);
    expect(items.map((i) => i.id)).not.toContain(noTasks.id);

    // A plain search by name or email works; linguist filters are ignored for staff steps.
    const byName = await adminGet(
      admin,
      `/linguists?suitable_for_task=${o.intakeId}&q=${tag}&service=subtitling&language=ny`,
    );
    expect(byName.status).toBe(200);
    expect(rowsOf(byName.body.results).map((i) => i.id)).toEqual([worker.id]);
    const byEmail = await adminGet(
      admin,
      `/linguists?suitable_for_task=${o.intakeId}&q=${encodeURIComponent(worker.email)}`,
    );
    expect(rowsOf(byEmail.body.results).map((i) => i.id)).toEqual([worker.id]);

    // Linguist tasks still give linguists.
    const linguists = await adminGet(admin, `/linguists?suitable_for_task=${o.proofreadId}`);
    expect(linguists.status).toBe(200);
    expect(
      rowsOf<{ candidate_type: string }>(linguists.body.results).every(
        (i) => i.candidate_type === 'linguist',
      ),
    ).toBe(true);

    expectError(
      await adminGet(viewer, `/linguists?suitable_for_task=${o.intakeId}`),
      403,
      'PERMISSION_DENIED',
    );
    expectError(
      await adminGet(admin, '/linguists?suitable_for_task=not-a-task'),
      400,
      'VALIDATION_ERROR',
    );
    expectError(
      await adminGet(admin, `/linguists?suitable_for_task=${randomUUID()}`),
      404,
      'NOT_FOUND',
    );
  });

  it('assigns a staff step to staff; a linguist is ASSIGNEE_NOT_ELIGIBLE', async () => {
    const worker = await staffWith(['tasks:work']);
    const o = await order();
    const refused = await adminPost(admin, `/tasks/${o.intakeId}/assign`, {
      assignee_id: subtitler.id,
    });
    expectError(refused, 409, 'ASSIGNEE_NOT_ELIGIBLE');
    expect(refused.body.error.details.reason).toBe('not_staff');
    const ok = await adminPost(admin, `/tasks/${o.intakeId}/assign`, { assignee_id: worker.id });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.warnings).toEqual([]);
    expect(ok.body.pay.rate_missing).toBe(false);
  });
});

describe('blocked tasks (problem 3)', () => {
  it('shows why a task is blocked, to staff and to the linguist', async () => {
    const o = await order();
    const detail = await adminGet(admin, `/tasks/${o.transcribeId}`);
    expect(detail.status).toBe(200);
    expect(detail.body).toMatchObject({ blocked: true, is_ready: false });
    const [blocker] = rowsOf<BlockedBy>(detail.body.blocked_by);
    expect(blocker).toMatchObject({
      task_id: o.intakeId,
      task_number: o.intakeRef,
      title: 'Intake check',
      staff_step: true,
      status: 'queued',
      assignee: null,
    });
    expect(detail.body.unblock_hint).toBe(
      `Assign or complete ${o.intakeRef} (Intake check) (unassigned)`,
    );

    const list = await adminGet(admin, `/tasks?request=${o.requestId}`);
    const rows = rowsOf<{ id: string; blocked: boolean }>(list.body.results);
    expect(rows.find((r) => r.id === o.intakeId)!.blocked).toBe(false);
    expect(rows.find((r) => r.id === o.transcribeId)!.blocked).toBe(true);

    const mine = await workGet(subtitler, `/tasks/${o.transcribeId}`);
    expect(mine.body).toMatchObject({
      blocked: true,
      unblock_hint: 'Waiting for: Intake check (staff)',
    });
    expect(rowsOf<BlockedBy>(mine.body.blocked_by)[0].assignee).toBeNull();
    const myList = await workGet(subtitler, '/tasks?page_size=100');
    const listed = rowsOf<{ id: string; unblock_hint: string | null }>(myList.body.results).find(
      (t) => t.id === o.timingId,
    );
    expect(listed!.unblock_hint).toBe('Waiting for: Intake check (staff), Transcription');
  });

  it('edits answer TASK_BLOCKED with blocked_by; start names the blockers too', async () => {
    const o = await order();
    const opened = await openSubtitles(subtitler, o.timingId);
    expect(opened.editable).toBe(false);
    const save = await workPut(subtitler, `/subtitle-tracks/${opened.track.id}/cues`, {
      base_version: opened.track.base_version,
      cues: [{ start_ms: 0, end_ms: 1000, text: 'Moni' }],
    });
    expectError(save, 409, 'TASK_BLOCKED');
    expect(rowsOf<BlockedBy>(save.body.error.details.blocked_by).map((b) => b.task_id)).toEqual([
      o.intakeId,
      o.transcribeId,
    ]);

    const start = await workPost(subtitler, `/tasks/${o.transcribeId}/start`);
    expectError(start, 409, 'TASK_NOT_READY');
    expect(start.body.error.details.unblock_hint).toBe('Waiting for: Intake check (staff)');
  });

  it('the assigned staff member completes the staff step and sees what it unblocks', async () => {
    const worker = await staffWith(['tasks:work']);
    const other = await staffWith(['tasks:work']);
    const o = await order();
    expect(
      (await adminPost(admin, `/tasks/${o.intakeId}/assign`, { assignee_id: worker.id })).status,
    ).toBe(200);

    // Only the assignee with tasks:work, only to complete it.
    expectError(
      await adminPost(other, `/tasks/${o.intakeId}/status`, { to: 'approved' }),
      403,
      'PERMISSION_DENIED',
    );
    expectError(
      await adminPost(worker, `/tasks/${o.intakeId}/status`, { to: 'skipped', reason: 'x' }),
      403,
      'PERMISSION_DENIED',
    );
    expectError(
      await adminPost(viewer, `/tasks/${o.intakeId}/status`, { to: 'approved' }),
      403,
      'PERMISSION_DENIED',
    );

    const done = await adminPost(worker, `/tasks/${o.intakeId}/status`, { to: 'approved' });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(done.body.status).toBe('approved');
    expect(rowsOf<{ task_id: string }>(done.body.unblocked).map((t) => t.task_id)).toEqual([
      o.transcribeId,
    ]);
    expect((await workPost(subtitler, `/tasks/${o.transcribeId}/start`)).status).toBe(200);
  });

  it('skips an intake check with a reason (audited); never the quality review', async () => {
    const o = await order();
    expectError(
      await adminPost(admin, `/tasks/${o.intakeId}/status`, { to: 'skipped' }),
      400,
      'VALIDATION_ERROR',
    );
    expectError(
      await adminPost(admin, `/tasks/${o.qaId}/status`, { to: 'skipped', reason: 'Rush job' }),
      409,
      'SKIP_NOT_ALLOWED',
    );
    expectError(
      await adminPost(admin, `/tasks/${o.proofreadId}/status`, { to: 'skipped', reason: 'No' }),
      409,
      'SKIP_NOT_ALLOWED',
    );
    const skipped = await adminPost(admin, `/tasks/${o.intakeId}/status`, {
      to: 'skipped',
      reason: 'File checked by the client',
    });
    expect(skipped.status, JSON.stringify(skipped.body)).toBe(200);
    expect(skipped.body.status).toBe('approved');
    expect(rowsOf<{ task_id: string }>(skipped.body.unblocked).map((t) => t.task_id)).toEqual([
      o.transcribeId,
    ]);
    expect(await auditCount(o.intakeId, 'task.skip')).toBe(1);
    const history = await prisma.status_history.findFirst({
      where: { entity_type: 'task', entity_id: o.intakeId, to_status: 'approved' },
      select: { reason: true },
    });
    expect(history?.reason).toBe('Skipped: File checked by the client');
  });

  it('with tasks.wait_for_staff_steps off, staff steps do not block linguists', async () => {
    const o = await order();
    try {
      await setSetting('tasks.wait_for_staff_steps', false);
      const mine = await workGet(subtitler, `/tasks/${o.transcribeId}`);
      expect(mine.body).toMatchObject({ blocked: false, blocked_by: [], unblock_hint: null });
      expect((await workPost(subtitler, `/tasks/${o.transcribeId}/start`)).status).toBe(200);
    } finally {
      await clearSetting('tasks.wait_for_staff_steps');
    }
    // Default (on): the next order's transcription waits for its intake check again.
    const next = await order();
    expect((await workGet(subtitler, `/tasks/${next.transcribeId}`)).body.blocked).toBe(true);
  });

  it('taskBlockers leaves out staff steps only when asked', () => {
    const siblings = [
      { id: 'a', sequence: 1, status: 'queued', task_type: 'intake_check' },
      { id: 'b', sequence: 2, status: 'approved', task_type: 'transcribe' },
      { id: 'c', sequence: 3, status: 'queued', task_type: 'proofread' },
      { id: 'd', sequence: 4, status: 'queued', task_type: 'qa_review' },
    ];
    const task = { id: 'c', sequence: 3 };
    expect(taskBlockers(task, siblings).map((t) => t.id)).toEqual(['a']);
    expect(taskBlockers(task, siblings, { waitForStaffSteps: false })).toEqual([]);
  });
});
