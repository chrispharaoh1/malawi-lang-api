import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { seedNotificationTemplates } from '../../prisma/notification-templates.js';
import { invoicedProject } from '../../tests/helpers/billing.js';
import { createProject, createStoredFile } from '../../tests/helpers/files.js';
import { clearSetting, setSetting } from '../../tests/helpers/linguists.js';
import { newClient, pricedService, type Client } from '../../tests/helpers/projects.js';
import { createUserWithRoles } from '../../tests/helpers/staff.js';
import { workOrder } from '../../tests/helpers/work.js';
import { prisma } from '../lib/prisma.js';
import { storage } from '../lib/storage.js';
import { alertOverdueTasks, cleanupAuthRecords, runFileRetention } from './maintenance.service.js';
import { notificationsSettled } from './notification.service.js';

const DAY = 86_400_000;
const daysAgo = (n: number) => new Date(Date.now() - n * DAY);
let client: Client;

beforeAll(async () => {
  await seedNotificationTemplates(prisma);
  client = await newClient();
});
afterEach(async () => {
  await clearSetting('files.retention_delete_enabled');
});
afterAll(async () => {
  await notificationsSettled();
  await prisma.$disconnect();
});

describe('overdue task alerts', () => {
  const alertsFor = (taskId: string) =>
    prisma.notifications.findMany({
      where: { event_type: 'task_overdue', entity_type: 'task', entity_id: taskId },
      select: { user_id: true },
    });

  it('tells the assignee and the assigner once per deadline', async () => {
    const linguist = await createUserWithRoles(['linguist'], 'linguist');
    const assigner = await createUserWithRoles(['admin']);
    const order = await workOrder(client.id, linguist.id, { dueAt: daysAgo(1) });
    await prisma.audit_logs.create({
      data: {
        actor_id: assigner.id,
        action: 'task.assign',
        entity_type: 'task',
        entity_id: order.taskId,
      },
    });

    await alertOverdueTasks();
    const first = await alertsFor(order.taskId);
    expect(first.map((n) => n.user_id).sort()).toEqual([linguist.id, assigner.id].sort());

    // Already told: the next hourly run sends nothing more.
    await alertOverdueTasks();
    expect(await alertsFor(order.taskId)).toHaveLength(first.length);

    // A task not yet due, and a finished one, are not alerted.
    const notDue = await workOrder(client.id, linguist.id, { dueAt: new Date(Date.now() + DAY) });
    const done = await workOrder(client.id, linguist.id, { dueAt: daysAgo(1) });
    await prisma.tasks.update({ where: { id: done.taskId }, data: { status: 'approved' } });
    await alertOverdueTasks();
    expect(await alertsFor(notDue.taskId)).toHaveLength(0);
    expect(await alertsFor(done.taskId)).toHaveLength(0);
  });
});

describe('session and token clean-up', () => {
  it('removes only records expired, revoked or used more than 30 days ago', async () => {
    const session = (expires: Date, revoked: Date | null = null) =>
      prisma.user_sessions.create({
        data: {
          user_id: client.id,
          refresh_token_hash: randomUUID(),
          expires_at: expires,
          revoked_at: revoked,
        },
        select: { id: true },
      });
    const token = (expires: Date, used: Date | null = null) =>
      prisma.auth_tokens.create({
        data: {
          user_id: client.id,
          token_type: 'reset_password',
          token_hash: randomUUID(),
          expires_at: expires,
          used_at: used,
        },
        select: { id: true },
      });
    const oldSession = await session(daysAgo(40));
    const revoked = await session(new Date(Date.now() + DAY), daysAgo(31));
    const recent = await session(daysAgo(5));
    const live = await session(new Date(Date.now() + 7 * DAY));
    const oldToken = await token(daysAgo(45));
    const used = await token(new Date(Date.now() + DAY), daysAgo(35));
    const liveToken = await token(new Date(Date.now() + DAY));

    expect(await cleanupAuthRecords()).toBeGreaterThanOrEqual(4);
    const sessions = await prisma.user_sessions.findMany({
      where: { id: { in: [oldSession.id, revoked.id, recent.id, live.id] } },
      select: { id: true },
    });
    expect(sessions.map((s) => s.id).sort()).toEqual([recent.id, live.id].sort());
    const tokens = await prisma.auth_tokens.findMany({
      where: { id: { in: [oldToken.id, used.id, liveToken.id] } },
      select: { id: true },
    });
    expect(tokens.map((t) => t.id)).toEqual([liveToken.id]);
  });
});

describe('file retention', () => {
  async function completedProjectFile(completedDaysAgo: number) {
    const project = await createProject(client.id, { status: 'completed' });
    await prisma.projects.update({
      where: { id: project.id },
      data: { completed_at: daysAgo(completedDaysAgo) },
    });
    const file = await createStoredFile({ projectId: project.id, uploadedBy: client.id });
    return { projectId: project.id, ...file };
  }
  const retentionAudit = (action: string, since: Date) =>
    prisma.audit_logs.findMany({
      where: { action, occurred_at: { gte: since } },
      select: { after_data: true },
    });

  it('is a dry run by default, removes only when enabled, and never touches disputed or unpaid projects', async () => {
    const start = new Date();
    const due = await completedProjectFile(200);
    const recent = await completedProjectFile(10);
    // Disputed: an open billing ticket.
    const disputed = await completedProjectFile(200);
    await prisma.support_tickets.create({
      data: {
        user_id: client.id,
        project_id: disputed.projectId,
        subject: 'Wrong amount',
        description: 'I was charged twice.',
        category: 'billing',
      },
    });
    // Unpaid: an issued invoice.
    const invoiced = await invoicedProject(client, (await pricedService()).code);
    await prisma.projects.update({
      where: { id: invoiced.projectId },
      data: { status: 'completed', completed_at: daysAgo(200) },
    });
    const unpaid = await createStoredFile({ projectId: invoiced.projectId, uploadedBy: client.id });

    // Dry run: reported and audited, nothing removed.
    const dry = await runFileRetention();
    expect(dry.mode).toBe('dry_run');
    expect(dry.source.ids).toContain(due.id);
    for (const kept of [recent.id, disputed.id, unpaid.id]) {
      expect(dry.source.ids).not.toContain(kept);
    }
    expect(dry.protected_count).toBeGreaterThanOrEqual(2);
    expect(await storage().headObject(due.storage_key)).not.toBeNull();
    const dryAudit = await retentionAudit('files.retention_dry_run', start);
    expect(JSON.stringify(dryAudit.map((a) => a.after_data))).toContain(due.id);

    // Enabled: the object is removed and the row is kept, marked deleted.
    await setSetting('files.retention_delete_enabled', true);
    const run = await runFileRetention();
    expect(run.mode).toBe('delete');
    expect(run.source.ids).toContain(due.id);
    expect(await storage().headObject(due.storage_key)).toBeNull();
    const rows = await prisma.files.findMany({
      where: { id: { in: [due.id, recent.id, disputed.id, unpaid.id] } },
      select: { id: true, deleted_at: true },
    });
    expect(rows).toHaveLength(4);
    expect(rows.filter((r) => r.deleted_at).map((r) => r.id)).toEqual([due.id]);
    for (const kept of [recent, disputed]) {
      expect(await storage().headObject(kept.storage_key)).not.toBeNull();
    }
    const deleteAudit = await retentionAudit('files.retention_delete', start);
    expect(JSON.stringify(deleteAudit.map((a) => a.after_data))).toContain(due.id);
  });
});
