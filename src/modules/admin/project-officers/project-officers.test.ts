import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { seedNotificationTemplates } from '../../../../prisma/notification-templates.js';
import {
  adminDelete,
  adminGet,
  adminPost,
  idsOf,
  staffWith,
} from '../../../../tests/helpers/admin.js';
import { expectError } from '../../../../tests/helpers/auth.js';
import { invoicedProject } from '../../../../tests/helpers/billing.js';
import { newClient, pricedService, type Client } from '../../../../tests/helpers/projects.js';
import {
  auditCount,
  createUserWithRoles,
  type SignedInUser,
} from '../../../../tests/helpers/staff.js';
import { app } from '../../../app.js';
import { prisma } from '../../../lib/prisma.js';
import { notificationsSettled } from '../../../services/notification.service.js';

const api = request(app);
vi.setConfig({ testTimeout: 30_000 });

let client: Client;
let serviceCode: string;
let admin: SignedInUser;
let superAdmin: SignedInUser;
let moderator: SignedInUser;
let officer: SignedInUser;
let order: { projectId: string; requestId: string; invoiceId: string; fileId: string };

/** Every place a hidden project must stay hidden: 404, never 403. */
async function expectHidden(user: SignedInUser) {
  const { projectId, requestId, invoiceId, fileId } = order;
  for (const path of [
    `/projects/${projectId}`,
    `/requests/${requestId}`,
    `/invoices/${invoiceId}`,
    `/projects/${projectId}/notes`,
  ]) {
    expectError(await adminGet(user, path), 404, 'NOT_FOUND');
  }
  for (const path of [`/files/${fileId}`, `/files/${fileId}/download`]) {
    expectError(await api.get(`/api/v1${path}`).set(user.auth), 404, 'NOT_FOUND');
  }
  const projects = await adminGet(user, `/projects?q=${order.projectId}&page_size=100`);
  expect(idsOf(projects.body.results)).not.toContain(projectId);
  expect((await adminGet(user, `/requests?project=${projectId}`)).body.count, 'request count').toBe(
    0,
  );
  expect((await adminGet(user, `/invoices?project=${projectId}`)).body.count).toBe(0);
}

async function expectVisible(user: SignedInUser) {
  const { projectId, requestId, invoiceId, fileId } = order;
  for (const path of [
    `/projects/${projectId}`,
    `/requests/${requestId}`,
    `/invoices/${invoiceId}`,
  ]) {
    const res = await adminGet(user, path);
    expect(res.status, `${path}: ${JSON.stringify(res.body)}`).toBe(200);
  }
  expect((await api.get(`/api/v1/files/${fileId}`).set(user.auth)).status).toBe(200);
  expect((await adminGet(user, `/requests?project=${projectId}`)).body.count).toBe(1);
  expect((await adminGet(user, `/invoices?project=${projectId}`)).body.count).toBe(1);
}

beforeAll(async () => {
  await seedNotificationTemplates(prisma);
  client = await newClient();
  serviceCode = (await pricedService()).code;
  [admin, superAdmin, moderator, officer] = await Promise.all([
    createUserWithRoles(['admin']),
    createUserWithRoles(['super_admin']),
    createUserWithRoles(['moderator']),
    createUserWithRoles(['officer']),
  ]);
  const invoiced = await invoicedProject(client, serviceCode);
  const file = await prisma.service_requests.findUniqueOrThrow({
    where: { id: invoiced.requestId },
    select: { file_id: true },
  });
  order = {
    projectId: invoiced.projectId,
    requestId: invoiced.requestId,
    invoiceId: invoiced.invoiceId,
    fileId: file.file_id!,
  };
});
afterAll(async () => {
  await prisma.$disconnect();
});

describe('an officer sees only the projects assigned to them', () => {
  it('hides an unassigned project everywhere (404), and admins see every project', async () => {
    await expectHidden(officer);
    for (const user of [admin, superAdmin]) await expectVisible(user);
    // The moderator keeps their access (projects:view_all).
    expect((await adminGet(moderator, `/projects/${order.projectId}`)).status).toBe(200);
  });

  it('assigning gives access, notifies and audits; unassigning takes it away at once', async () => {
    const assigned = await adminPost(admin, `/projects/${order.projectId}/officers`, {
      user_id: officer.id,
    });
    expect(assigned.status, JSON.stringify(assigned.body)).toBe(201);
    expect(assigned.body).toMatchObject({
      created: true,
      officer: {
        user_id: officer.id,
        assigned_by: { id: admin.id },
        assigned_at: expect.any(String),
      },
    });
    await expectVisible(officer);
    expect(await auditCount(order.projectId, 'project.officer_assign')).toBe(1);
    await notificationsSettled();
    expect(
      await prisma.notifications.count({
        where: { user_id: officer.id, event_type: 'project_officer_assigned' },
      }),
    ).toBe(1);

    // Again: nothing new.
    const again = await adminPost(admin, `/projects/${order.projectId}/officers`, {
      user_id: officer.id,
    });
    expect(again.status).toBe(200);
    expect(again.body.created).toBe(false);
    const listed = await adminGet(superAdmin, `/projects/${order.projectId}/officers`);
    expect(listed.body.results).toEqual([expect.objectContaining({ user_id: officer.id })]);

    // Counts match lists.
    const projects = await adminGet(officer, '/projects?page_size=100');
    expect(projects.body.count).toBe(projects.body.results.length);
    expect(idsOf(projects.body.results)).toContain(order.projectId);
    const dashboard = await adminGet(officer, '/dashboard');
    const byStatus = dashboard.body.projects_by_status as Record<string, number>;
    expect(Object.values(byStatus).reduce((a, b) => a + b, 0)).toBe(projects.body.count);

    const removed = await adminDelete(admin, `/projects/${order.projectId}/officers/${officer.id}`);
    expect(removed.status, JSON.stringify(removed.body)).toBe(204);
    await expectHidden(officer);
    expect(await auditCount(order.projectId, 'project.officer_unassign')).toBe(1);
    expect((await adminGet(officer, '/projects?page_size=100')).body.count).toBe(
      projects.body.count - 1,
    );
    expectError(
      await adminDelete(admin, `/projects/${order.projectId}/officers/${officer.id}`),
      404,
      'NOT_FOUND',
    );
  });

  it('a task in the project assigned to them opens it too', async () => {
    const other = await createUserWithRoles(['officer']);
    const task = await prisma.tasks.create({
      data: { service_request_id: order.requestId, task_type: 'qa_review', assignee_id: other.id },
    });
    expect((await adminGet(other, `/projects/${order.projectId}`)).status).toBe(200);
    await prisma.tasks.update({ where: { id: task.id }, data: { status: 'cancelled' } });
    await prisma.tasks.delete({ where: { id: task.id } });
    expectError(await adminGet(other, `/projects/${order.projectId}`), 404, 'NOT_FOUND');
  });
});

describe('managing officers', () => {
  it('is for admins and super admins only', async () => {
    const path = `/projects/${order.projectId}/officers`;
    for (const user of [officer, moderator]) {
      expectError(await adminGet(user, path), 403, 'PERMISSION_DENIED');
      expectError(await adminPost(user, path, { user_id: officer.id }), 403, 'PERMISSION_DENIED');
      expectError(await adminDelete(user, `${path}/${officer.id}`), 403, 'PERMISSION_DENIED');
      expectError(await adminGet(user, '/officers/available'), 403, 'PERMISSION_DENIED');
    }
    expectError(await api.get(`/api/v1/admin${path}`), 401, 'UNAUTHORIZED');
  });

  it('refuses bad input and people who cannot be officers', async () => {
    const path = `/projects/${order.projectId}/officers`;
    for (const body of [{}, { user_id: 'x' }, { user_id: officer.id, role: 'lead' }]) {
      expectError(await adminPost(admin, path, body), 400, 'VALIDATION_ERROR');
    }
    expectError(await adminGet(admin, '/projects/x/officers'), 400, 'VALIDATION_ERROR');
    expectError(
      await adminPost(admin, `/projects/${randomUUID()}/officers`, { user_id: officer.id }),
      404,
      'NOT_FOUND',
    );
    const noRequests = await staffWith(['quotes:view'], 'own');
    for (const [user, reason] of [
      [client.id, 'not_staff'],
      [randomUUID(), 'not_staff'],
      [admin.id, 'sees_all_projects'],
      [noRequests.id, 'cannot_view_requests'],
    ] as const) {
      const res = expectError(
        await adminPost(admin, path, { user_id: user }),
        422,
        'OFFICER_NOT_ELIGIBLE',
      );
      expect(res.details).toMatchObject({ reason });
    }
    expectError(
      await adminGet(admin, '/officers/available?page_size=500'),
      400,
      'VALIDATION_ERROR',
    );
    expectError(await adminGet(admin, '/officers/available?role=x'), 400, 'VALIDATION_ERROR');
  });

  it('lists the staff who can be assigned, searchable by name and email', async () => {
    const q = encodeURIComponent(officer.email);
    const res = await adminGet(admin, `/officers/available?q=${q}&project_id=${order.projectId}`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.results).toEqual([
      expect.objectContaining({
        id: officer.id,
        email: officer.email,
        roles: [expect.objectContaining({ slug: 'officer' })],
        assigned_to_project: false,
      }),
    ]);
    // Staff who already see every project are not offered.
    const adminQ = encodeURIComponent(admin.email);
    expect((await adminGet(admin, `/officers/available?q=${adminQ}`)).body.count).toBe(0);
  });
});
