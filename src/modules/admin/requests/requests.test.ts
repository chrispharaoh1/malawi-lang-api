import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedNotificationTemplates } from '../../../../prisma/notification-templates.js';
import {
  adminGet,
  assignOfficer,
  adminPatch,
  adminPost,
  rowsOf,
  staffWith,
  statusOf,
  submittedProject,
} from '../../../../tests/helpers/admin.js';
import { expectError } from '../../../../tests/helpers/auth.js';
import { newClient, pricedService, type Client } from '../../../../tests/helpers/projects.js';
import { auditCount, type SignedInUser } from '../../../../tests/helpers/staff.js';
import { prisma } from '../../../lib/prisma.js';
import { notificationsSettled } from '../../../services/notification.service.js';

const ALL_REQUESTS = [
  'requests:view',
  'requests:edit',
  'requests:assign',
  'requests:change_status',
];

let admin: SignedInUser;
let viewer: SignedInUser;
let officerOwn: SignedInUser;
let client: Client;
let serviceCode: string;

beforeAll(async () => {
  await seedNotificationTemplates(prisma);
  [admin, viewer, officerOwn, client] = await Promise.all([
    staffWith(ALL_REQUESTS),
    staffWith(['requests:view']),
    staffWith(ALL_REQUESTS, 'own'),
    newClient(),
  ]);
  serviceCode = (await pricedService()).code;
});
afterAll(async () => {
  await notificationsSettled();
  await prisma.$disconnect();
});

type Row = { id: string; [key: string]: unknown };
const ids = (body: { results: Row[] }) => body.results.map((r) => r.id);
const status = (user: SignedInUser, id: string, to: string, reason?: string) =>
  adminPost(user, `/requests/${id}/status`, { to, ...(reason !== undefined && { reason }) });

describe('listing and searching requests', () => {
  it('filters by project, status, assignee, priority and tag, and searches', async () => {
    const title = `Search ${randomUUID().slice(0, 8)}`;
    const { projectId, requestIds } = await submittedProject(client, serviceCode, {
      requests: 2,
      title,
    });
    const [first, second] = requestIds as [string, string];
    await prisma.service_requests.update({ where: { id: second }, data: { priority: 'urgent' } });

    const list = await adminGet(admin, `/requests?project=${projectId}`);
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    expect(list.body.count).toBe(2);
    expect(list.body.results[0]).toMatchObject({
      status: 'submitted',
      service: { code: serviceCode },
      project: { id: projectId, title },
      client: { id: client.id, email: client.email },
      quantity: '10',
      line_total: '1000.00',
      assigned_officer: null,
    });

    expect(ids((await adminGet(admin, `/requests?q=${encodeURIComponent(title)}`)).body)).toEqual(
      expect.arrayContaining([first, second]),
    );
    const byEmail = await adminGet(admin, `/requests?q=${encodeURIComponent(client.email)}`);
    expect(ids(byEmail.body)).toEqual(expect.arrayContaining([first, second]));
    const file = await prisma.files.findFirstOrThrow({
      where: { service_requests: { some: { id: first } } },
    });
    expect(
      ids(
        (
          await adminGet(
            admin,
            `/requests?q=${encodeURIComponent(file.original_name)}&project=${projectId}`,
          )
        ).body,
      ),
    ).toContain(first);

    const sorted = await adminGet(admin, `/requests?project=${projectId}&sort=-priority`);
    expect(ids(sorted.body)).toEqual([second, first]);
    expect(
      ids((await adminGet(admin, `/requests?project=${projectId}&priority=urgent`)).body),
    ).toEqual([second]);
    expect(
      (
        await adminGet(
          admin,
          `/requests?project=${projectId}&status=submitted,under_review&assignee=none`,
        )
      ).body.count,
    ).toBe(2);
    expect((await adminGet(admin, `/requests?project=${projectId}&status=queued`)).body.count).toBe(
      0,
    );

    const tag = await prisma.tags.create({ data: { name: `t-${randomUUID().slice(0, 8)}` } });
    await prisma.entity_tags.create({
      data: { tag_id: tag.id, entity_type: 'service_request', entity_id: first },
    });
    const tagged = await adminGet(admin, `/requests?tag=${tag.id}`);
    expect(ids(tagged.body)).toEqual([first]);
    expect(tagged.body.results[0].tags).toEqual([
      { id: tag.id, name: tag.name, colour: tag.colour },
    ]);

    // Paging across the priority buckets.
    const page2 = await adminGet(
      admin,
      `/requests?project=${projectId}&sort=-priority&page_size=1&page=2`,
    );
    expect(ids(page2.body)).toEqual([first]);
  });

  it('filters by deadline and creation date (Malawi days)', async () => {
    const { projectId, requestId } = await submittedProject(client, serviceCode);
    await prisma.service_requests.update({
      where: { id: requestId },
      data: { due_at: new Date('2031-03-10T21:30:00Z') }, // 23:30 on 10 March in Malawi
    });
    const query = (q: string) => adminGet(admin, `/requests?project=${projectId}&${q}`);
    expect((await query('due_from=2031-03-10&due_to=2031-03-10')).body.count).toBe(1);
    expect((await query('due_from=2031-03-11')).body.count).toBe(0);
    expect((await query('due_to=2031-03-09')).body.count).toBe(0);
  });

  it('rejects unknown filters and bad values', async () => {
    for (const q of [
      'status=lost',
      'priority=asap',
      'sort=title',
      'due_from=31-12-2030',
      'colour=red',
    ]) {
      expectError(await adminGet(admin, `/requests?${q}`), 400, 'VALIDATION_ERROR');
    }
  });
});

describe('request detail', () => {
  it('has project, contacts, file, price, history and no storage keys', async () => {
    const { projectId, requestId } = await submittedProject(client, serviceCode);
    const res = await adminGet(viewer, `/requests/${requestId}`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({
      id: requestId,
      project: { id: projectId, status: 'submitted', total_amount: '1000.00' },
      client: { id: client.id, email: client.email },
      file: { kind: 'source', scan_status: expect.any(String) },
      unit_price: '100.00',
      tasks: [],
      quotes: [],
      invoices: [],
      notes_count: 0,
    });
    // Requests are created as submitted; history starts with the first staff change.
    expect(res.body.history).toEqual([]);
    const text = JSON.stringify(res.body);
    expect(text).not.toContain('storage_key');
    expect(text).not.toContain(`projects/${projectId}/`);
    expectError(await adminGet(viewer, `/requests/${randomUUID()}`), 404, 'NOT_FOUND');
    expectError(await adminGet(viewer, '/requests/nope'), 400, 'VALIDATION_ERROR');
  });
});

describe('editing a request', () => {
  it('overrides the price, recalculating the line and the project total', async () => {
    const { projectId, requestIds } = await submittedProject(client, serviceCode, { requests: 2 });
    const id = requestIds[0];
    const res = await adminPatch(admin, `/requests/${id}`, {
      unit_price: '150.5',
      quantity: 12,
      priority: 'high',
      due_at: '2031-01-15T12:00:00+02:00',
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({
      unit_price: '150.50',
      quantity: '12',
      line_total: '1806.00',
      priority: 'high',
      estimated_by_system: false,
    });
    const project = await prisma.projects.findUniqueOrThrow({ where: { id: projectId } });
    expect(project.total_amount.toFixed(2)).toBe('2806.00');
    const audit = await prisma.audit_logs.findFirstOrThrow({
      where: { entity_id: id, action: 'service_request.update' },
    });
    expect(audit.before_data).toMatchObject({ unit_price: '100', line_total: '1000' });
    expect(audit.after_data).toMatchObject({ line_total: '1806', estimated_by_system: false });
  });

  it('refuses a price change once the client has accepted, and bad input', async () => {
    const { requestId } = await submittedProject(client, serviceCode);
    await prisma.service_requests.update({ where: { id: requestId }, data: { status: 'queued' } });
    expectError(
      await adminPatch(admin, `/requests/${requestId}`, { unit_price: 90 }),
      409,
      'PRICE_NOT_EDITABLE',
    );
    // Priority may still change.
    expect((await adminPatch(admin, `/requests/${requestId}`, { priority: 'low' })).status).toBe(
      200,
    );
    for (const body of [
      {},
      { unit_price: 'cheap' },
      { quantity: 0 },
      { priority: 'asap' },
      { assigned_officer_id: admin.id },
    ]) {
      expectError(await adminPatch(admin, `/requests/${requestId}`, body), 400, 'VALIDATION_ERROR');
    }
    expectError(
      await adminPatch(viewer, `/requests/${requestId}`, { priority: 'low' }),
      403,
      'PERMISSION_DENIED',
    );
  });
});

describe('changing status', () => {
  it('needs a reason, records history and moves the project with its last request', async () => {
    const { projectId, requestIds } = await submittedProject(client, serviceCode, { requests: 2 });
    const [a, b] = requestIds as [string, string];
    expectError(await status(admin, a, 'under_review'), 400, 'VALIDATION_ERROR');
    expectError(await status(admin, a, 'under_review', ' '), 400, 'VALIDATION_ERROR');

    const first = await status(admin, a, 'under_review', 'Checking the audio');
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body.status).toBe('under_review');
    // The other request is still submitted: the project waits.
    expect(await statusOf('project', projectId)).toBe('submitted');
    expect(await statusOf('request', b)).toBe('submitted');

    await status(admin, b, 'under_review', 'Checking the audio');
    expect(await statusOf('project', projectId)).toBe('under_review');

    const history = await adminGet(viewer, `/requests/${a}/history`);
    expect(history.status).toBe(200);
    expect(rowsOf(history.body.results).at(-1)).toMatchObject({
      from_status: 'submitted',
      to_status: 'under_review',
      reason: 'Checking the audio',
      changed_by: { id: admin.id, full_name: expect.any(String) },
    });
    expect(await auditCount(a, 'service_request.status_change')).toBe(1);

    expectError(
      await status(admin, a, 'completed', 'Skip ahead'),
      409,
      'INVALID_STATUS_TRANSITION',
    );
    expectError(await status(viewer, a, 'quote_sent', 'x'), 403, 'PERMISSION_DENIED');
  });

  it('holds and resumes only to the previous status', async () => {
    const { projectId, requestId } = await submittedProject(client, serviceCode);
    await status(admin, requestId, 'under_review', 'Review');
    expectError(await adminPost(admin, `/requests/${requestId}/hold`, {}), 400, 'VALIDATION_ERROR');
    const held = await adminPost(admin, `/requests/${requestId}/hold`, {
      reason: 'Waiting for audio',
    });
    expect(held.status, JSON.stringify(held.body)).toBe(200);
    expect(held.body.status).toBe('on_hold');
    expect(await statusOf('project', projectId)).toBe('on_hold');

    const wrong = expectError(
      await status(admin, requestId, 'submitted', 'Resume'),
      409,
      'INVALID_STATUS_TRANSITION',
    );
    expect(wrong.details).toMatchObject({ resume_to: 'under_review' });
    expect((await status(admin, requestId, 'under_review', 'Audio arrived')).status).toBe(200);
    expect(await statusOf('project', projectId)).toBe('under_review');
  });

  it('cancels a request; the last one cancels the project', async () => {
    const { projectId, requestIds } = await submittedProject(client, serviceCode, { requests: 2 });
    const [a, b] = requestIds as [string, string];
    expectError(await adminPost(admin, `/requests/${a}/cancel`, {}), 400, 'VALIDATION_ERROR');
    expect((await adminPost(admin, `/requests/${a}/cancel`, { reason: 'Duplicate' })).status).toBe(
      200,
    );
    let project = await prisma.projects.findUniqueOrThrow({ where: { id: projectId } });
    expect(project.status).toBe('submitted');
    expect(project.total_amount.toFixed(2)).toBe('1000.00');

    await adminPost(admin, `/requests/${b}/cancel`, { reason: 'Client changed their mind' });
    project = await prisma.projects.findUniqueOrThrow({ where: { id: projectId } });
    expect(project).toMatchObject({
      status: 'cancelled',
      cancel_reason: 'Client changed their mind',
    });
    expect(project.cancelled_at).not.toBeNull();
    expect(project.total_amount.toFixed(2)).toBe('0.00');
  });
});

describe('assigning an officer', () => {
  it('assigns, joins the project conversation and notifies the officer', async () => {
    const { projectId, requestId } = await submittedProject(client, serviceCode);
    const officer = await staffWith(['requests:view']);
    const res = await adminPost(admin, `/requests/${requestId}/assign`, { officer_id: officer.id });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.assigned_officer).toMatchObject({ id: officer.id });
    const project = await prisma.projects.findUniqueOrThrow({ where: { id: projectId } });
    expect(project.assigned_officer_id).toBe(officer.id);
    const conversation = await prisma.conversations.findFirstOrThrow({
      where: { project_id: projectId, conversation_type: 'project' },
      include: { conversation_participants: true },
    });
    expect(conversation.conversation_participants.map((p) => p.user_id)).toEqual(
      expect.arrayContaining([client.id, officer.id]),
    );
    await notificationsSettled();
    expect(
      await prisma.notifications.count({
        where: { user_id: officer.id, event_type: 'request_assigned', entity_id: requestId },
      }),
    ).toBe(1);
    expect(await auditCount(requestId, 'service_request.assign')).toBe(1);

    // Assigning again: no second conversation or participant.
    const other = await staffWith(['requests:view']);
    await adminPost(admin, `/requests/${requestId}/assign`, { officer_id: other.id });
    expect(await prisma.conversations.count({ where: { project_id: projectId } })).toBe(1);
    // The project keeps its first officer.
    expect(
      (await prisma.projects.findUniqueOrThrow({ where: { id: projectId } })).assigned_officer_id,
    ).toBe(officer.id);
  });

  it('accepts only active staff who can view requests', async () => {
    const { requestId } = await submittedProject(client, serviceCode);
    const noView = await staffWith(['quotes:view']);
    for (const officerId of [client.id, noView.id, randomUUID()]) {
      expectError(
        await adminPost(admin, `/requests/${requestId}/assign`, { officer_id: officerId }),
        422,
        'OFFICER_NOT_ELIGIBLE',
      );
    }
    expectError(
      await adminPost(admin, `/requests/${requestId}/assign`, { officer_id: 'x' }),
      400,
      'VALIDATION_ERROR',
    );
    expectError(
      await adminPost(viewer, `/requests/${requestId}/assign`, { officer_id: admin.id }),
      403,
      'PERMISSION_DENIED',
    );
  });
});

describe('bulk actions', () => {
  it('runs each request on its own and reports partial failure', async () => {
    const { requestIds } = await submittedProject(client, serviceCode, { requests: 2 });
    const [ok, stuck] = requestIds as [string, string];
    await prisma.service_requests.update({ where: { id: stuck }, data: { status: 'queued' } });
    const missing = randomUUID();
    const res = await adminPost(admin, '/requests/bulk', {
      ids: [ok, stuck, missing],
      action: 'status',
      value: 'under_review',
      reason: 'Batch review',
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ succeeded: 1, failed: 2 });
    expect(res.body.results).toEqual([
      { id: ok, ok: true, error_code: null },
      { id: stuck, ok: false, error_code: 'INVALID_STATUS_TRANSITION' },
      { id: missing, ok: false, error_code: 'NOT_FOUND' },
    ]);
    expect(await statusOf('request', ok)).toBe('under_review');

    const priority = await adminPost(admin, '/requests/bulk', {
      ids: [ok, stuck],
      action: 'priority',
      value: 'urgent',
    });
    expect(priority.body.succeeded).toBe(2);
    const officer = await staffWith(['requests:view']);
    const assigned = await adminPost(admin, '/requests/bulk', {
      ids: [ok],
      action: 'assign',
      value: officer.id,
    });
    expect(assigned.body.results[0]).toMatchObject({ ok: true });
  });

  it('checks the extra permission and the body', async () => {
    const changer = await staffWith(['requests:view', 'requests:change_status']);
    expectError(
      await adminPost(changer, '/requests/bulk', {
        ids: [randomUUID()],
        action: 'assign',
        value: changer.id,
      }),
      403,
      'PERMISSION_DENIED',
    );
    for (const body of [
      { ids: [randomUUID()], action: 'status', value: 'under_review' },
      { ids: [randomUUID()], action: 'status', value: 'lost', reason: 'x' },
      { ids: [], action: 'priority', value: 'low' },
      { ids: Array.from({ length: 101 }, () => randomUUID()), action: 'priority', value: 'low' },
      { ids: [randomUUID()], action: 'delete', value: 'x' },
    ]) {
      expectError(await adminPost(admin, '/requests/bulk', body), 400, 'VALIDATION_ERROR');
    }
  });
});

describe('scope own', () => {
  it('shows an officer only the requests of projects assigned to them', async () => {
    const { projectId, requestIds } = await submittedProject(client, serviceCode, { requests: 2 });
    const [a, b] = requestIds as [string, string];
    expect((await adminGet(officerOwn, `/requests?project=${projectId}`)).body.count).toBe(0);
    expectError(await adminGet(officerOwn, `/requests/${a}`), 404, 'NOT_FOUND');
    expectError(await status(officerOwn, a, 'under_review', 'x'), 404, 'NOT_FOUND');

    // Naming them on a request alone no longer opens it (Prompt B8: project_officers does).
    await prisma.service_requests.update({
      where: { id: a },
      data: { assigned_officer_id: officerOwn.id },
    });
    expectError(await adminGet(officerOwn, `/requests/${a}`), 404, 'NOT_FOUND');

    // Assigned the project: all its requests are in scope.
    await assignOfficer(projectId, officerOwn.id);
    expect((await adminGet(officerOwn, `/requests?project=${projectId}`)).body.count).toBe(2);
    expect((await adminGet(officerOwn, `/requests/${a}`)).status).toBe(200);
    expect((await adminGet(officerOwn, `/requests/${b}/history`)).status).toBe(200);
  });
});
