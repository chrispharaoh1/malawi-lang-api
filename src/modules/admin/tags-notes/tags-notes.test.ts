import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  adminDelete,
  adminGet,
  idsOf,
  rowsOf,
  adminPost,
  staffWith,
  submittedProject,
} from '../../../../tests/helpers/admin.js';
import { expectError } from '../../../../tests/helpers/auth.js';
import { newClient, pricedService, type Client } from '../../../../tests/helpers/projects.js';
import { auditCount, type SignedInUser } from '../../../../tests/helpers/staff.js';
import { app } from '../../../app.js';
import { prisma } from '../../../lib/prisma.js';

const api = request(app);

let editor: SignedInUser;
let viewer: SignedInUser;
let client: Client;
let serviceCode: string;

beforeAll(async () => {
  [editor, viewer, client] = await Promise.all([
    staffWith(['requests:view', 'requests:edit']),
    staffWith(['requests:view']),
    newClient(),
  ]);
  serviceCode = (await pricedService()).code;
});
afterAll(async () => {
  await prisma.$disconnect();
});

const tagName = () => `Tag ${randomUUID().slice(0, 8)}`;

describe('tags', () => {
  it('creates unique tags and lists them', async () => {
    const name = tagName();
    const res = await adminPost(editor, '/tags', { name, colour: '#aa00ff' });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toMatchObject({ name, colour: '#AA00FF' });
    expect(await auditCount(res.body.id as string, 'tag.create')).toBe(1);
    expectError(await adminPost(editor, '/tags', { name: name.toUpperCase() }), 409, 'TAG_EXISTS');
    for (const body of [
      { name: '' },
      { name: 'x', colour: 'red' },
      { name: 'x'.repeat(51) },
      { name: 'x', id: 1 },
    ]) {
      expectError(await adminPost(editor, '/tags', body), 400, 'VALIDATION_ERROR');
    }
    expectError(await adminPost(viewer, '/tags', { name: tagName() }), 403, 'PERMISSION_DENIED');

    const list = await adminGet(viewer, `/tags?q=${encodeURIComponent(name)}`);
    expect(idsOf(list.body.results)).toEqual([res.body.id]);
  });

  it('attaches to projects and requests, idempotently, and detaches', async () => {
    const { projectId, requestId } = await submittedProject(client, serviceCode);
    const tag = (await adminPost(editor, '/tags', { name: tagName() })).body as { id: string };

    const attached = await adminPost(editor, `/requests/${requestId}/tags`, { tag_id: tag.id });
    expect(attached.status, JSON.stringify(attached.body)).toBe(200);
    expect(idsOf(attached.body.results)).toEqual([tag.id]);
    expect(
      (await adminPost(editor, `/requests/${requestId}/tags`, { tag_id: tag.id })).status,
    ).toBe(200);
    expect(await auditCount(requestId, 'tag.attach')).toBe(1);
    const stored = await prisma.entity_tags.findMany({ where: { entity_id: requestId } });
    expect(stored).toEqual([
      { tag_id: tag.id, entity_type: 'service_request', entity_id: requestId },
    ]);

    await adminPost(editor, `/projects/${projectId}/tags`, { tag_id: tag.id });
    expect(idsOf((await adminGet(viewer, `/projects?tag=${tag.id}`)).body.results)).toEqual([
      projectId,
    ]);

    expect((await adminDelete(editor, `/requests/${requestId}/tags/${tag.id}`)).status).toBe(204);
    expectError(
      await adminDelete(editor, `/requests/${requestId}/tags/${tag.id}`),
      404,
      'NOT_FOUND',
    );
    expectError(
      await adminPost(editor, `/requests/${requestId}/tags`, { tag_id: randomUUID() }),
      404,
      'NOT_FOUND',
    );
    expectError(
      await adminPost(viewer, `/requests/${requestId}/tags`, { tag_id: tag.id }),
      403,
      'PERMISSION_DENIED',
    );
  });
});

describe('internal notes', () => {
  it('adds and lists notes with their author, newest first', async () => {
    const { requestId } = await submittedProject(client, serviceCode);
    const first = await adminPost(editor, `/requests/${requestId}/notes`, {
      body: 'Called the client',
    });
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    expect(first.body).toMatchObject({ body: 'Called the client', author: { id: editor.id } });
    await adminPost(editor, `/requests/${requestId}/notes`, { body: 'Audio is noisy' });

    const list = await adminGet(viewer, `/requests/${requestId}/notes`);
    expect(list.status).toBe(200);
    expect(rowsOf<{ body: string }>(list.body.results).map((n) => n.body)).toEqual([
      'Audio is noisy',
      'Called the client',
    ]);
    expect((await adminGet(viewer, `/requests/${requestId}`)).body.notes_count).toBe(2);
    // The note text is not copied into the audit log.
    const audit = await prisma.audit_logs.findFirstOrThrow({
      where: { entity_id: requestId, action: 'internal_note.create' },
    });
    expect(JSON.stringify(audit.after_data)).not.toContain('Called');

    for (const body of [{ body: '' }, { body: 'x'.repeat(5001) }, { text: 'x' }]) {
      expectError(
        await adminPost(editor, `/requests/${requestId}/notes`, body),
        400,
        'VALIDATION_ERROR',
      );
    }
    expectError(
      await adminPost(viewer, `/requests/${requestId}/notes`, { body: 'x' }),
      403,
      'PERMISSION_DENIED',
    );
  });

  it('never shows notes to the client', async () => {
    const { projectId } = await submittedProject(client, serviceCode);
    await adminPost(editor, `/projects/${projectId}/notes`, { body: 'SECRET-NOTE pays late' });
    for (const path of [`/projects/${projectId}`, `/projects/${projectId}/timeline`]) {
      const res = await api.get(`/api/v1${path}`).set(client.auth);
      expect(JSON.stringify(res.body)).not.toContain('SECRET-NOTE');
    }
    expectError(await adminGet(client, `/projects/${projectId}/notes`), 403, 'PERMISSION_DENIED');
  });
});

describe('entity types and scope', () => {
  it('allows only the listed entity types', async () => {
    const id = randomUUID();
    for (const type of ['users', 'widgets', 'invoices', 'roles']) {
      expectError(await adminGet(editor, `/${type}/${id}/notes`), 404, 'NOT_FOUND');
      expectError(await adminPost(editor, `/${type}/${id}/notes`, { body: 'x' }), 404, 'NOT_FOUND');
    }
    expectError(await adminGet(editor, `/projects/${id}/notes`), 404, 'NOT_FOUND');
    expectError(await adminGet(editor, '/projects/nope/notes'), 400, 'VALIDATION_ERROR');
  });

  it('uses the entity type permissions: clients, tickets and enquiries', async () => {
    const clientsReader = await staffWith(['clients:view']);
    const clientsEditor = await staffWith(['clients:view', 'clients:edit']);
    const support = await staffWith(['support:view']);
    const supportReply = await staffWith(['support:view', 'support:reply']);

    // Clients: clients:view to read, clients:edit to write; only client accounts.
    expectError(await adminGet(editor, `/clients/${client.id}/notes`), 403, 'PERMISSION_DENIED');
    expect((await adminGet(clientsReader, `/clients/${client.id}/notes`)).status).toBe(200);
    expectError(
      await adminPost(clientsReader, `/clients/${client.id}/notes`, { body: 'x' }),
      403,
      'PERMISSION_DENIED',
    );
    const note = await adminPost(clientsEditor, `/clients/${client.id}/notes`, { body: 'VIP' });
    expect(note.status).toBe(201);
    expect(
      await prisma.internal_notes.count({ where: { entity_type: 'user', entity_id: client.id } }),
    ).toBeGreaterThan(0);
    expectError(await adminGet(clientsReader, `/clients/${editor.id}/notes`), 404, 'NOT_FOUND');

    // Tickets and enquiries: support:view to read, support:reply to write.
    const ticket = await prisma.support_tickets.create({
      data: {
        user_id: client.id,
        subject: 'Help',
        description: 'Please',
        first_response_due_at: new Date(),
      },
    });
    const enquiry = await prisma.enquiries.create({
      data: { enquiry_type: 'contact', name: 'Visitor', email: 'v@example.test', message: 'Hello' },
    });
    expectError(await adminGet(editor, `/tickets/${ticket.id}/notes`), 403, 'PERMISSION_DENIED');
    expect((await adminGet(support, `/tickets/${ticket.id}/notes`)).status).toBe(200);
    expect((await adminGet(support, `/enquiries/${enquiry.id}/notes`)).status).toBe(200);
    expectError(
      await adminPost(support, `/tickets/${ticket.id}/notes`, { body: 'x' }),
      403,
      'PERMISSION_DENIED',
    );
    expect(
      (await adminPost(supportReply, `/tickets/${ticket.id}/notes`, { body: 'Known bug' })).status,
    ).toBe(201);
    expect(
      (await adminPost(supportReply, `/enquiries/${enquiry.id}/notes`, { body: 'Called back' }))
        .status,
    ).toBe(201);
    const stored = await prisma.internal_notes.findMany({
      where: { entity_id: { in: [ticket.id, enquiry.id] } },
      select: { entity_type: true },
    });
    expect(stored.map((s) => s.entity_type).sort()).toEqual(['enquiry', 'ticket']);
  });

  it('applies scope own: projects, requests and clients assigned to the officer', async () => {
    const own = await staffWith(['requests:view', 'requests:edit', 'clients:view'], 'own');
    const ownClient = await newClient();
    const { projectId, requestId } = await submittedProject(ownClient, serviceCode);
    expectError(await adminGet(own, `/projects/${projectId}/notes`), 404, 'NOT_FOUND');
    expectError(await adminGet(own, `/requests/${requestId}/notes`), 404, 'NOT_FOUND');
    expectError(await adminGet(own, `/clients/${ownClient.id}/notes`), 404, 'NOT_FOUND');
    await prisma.projects.update({
      where: { id: projectId },
      data: { assigned_officer_id: own.id },
    });
    expect((await adminGet(own, `/projects/${projectId}/notes`)).status).toBe(200);
    expect((await adminGet(own, `/requests/${requestId}/notes`)).status).toBe(200);
    expect((await adminGet(own, `/clients/${ownClient.id}/notes`)).status).toBe(200);
  });
});
