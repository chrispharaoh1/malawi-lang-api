import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  adminGet,
  assignOfficer,
  idsOf,
  rowsOf,
  adminPatch,
  adminPost,
  staffWith,
  statusOf,
  submittedProject,
} from '../../../../tests/helpers/admin.js';
import { expectError } from '../../../../tests/helpers/auth.js';
import { putPart } from '../../../../tests/helpers/files.js';
import { newClient, pricedService, type Client } from '../../../../tests/helpers/projects.js';
import { auditCount, type SignedInUser } from '../../../../tests/helpers/staff.js';
import { app } from '../../../app.js';
import { prisma } from '../../../lib/prisma.js';
import { STAFF_CREATED_NOTE } from './projects.service.js';

const api = request(app);
const ALL = [
  'requests:view',
  'requests:create',
  'requests:edit',
  'requests:change_status',
  'files:download',
];

let admin: SignedInUser;
let viewer: SignedInUser;
let officerOwn: SignedInUser;
let client: Client;
let serviceCode: string;

beforeAll(async () => {
  [admin, viewer, officerOwn, client] = await Promise.all([
    staffWith(ALL),
    staffWith(['requests:view']),
    staffWith(ALL, 'own'),
    newClient(),
  ]);
  serviceCode = (await pricedService()).code;
});
afterAll(async () => {
  await prisma.$disconnect();
});

const uploadBody = (overrides: object = {}) => ({
  file_name: 'Phone interview.mp3',
  size_bytes: 11,
  mime_type: 'audio/mpeg',
  kind: 'source',
  ...overrides,
});

describe('creating a project for a client', () => {
  it('creates a manual draft by client email', async () => {
    const res = await adminPost(admin, '/projects', {
      client_email: client.email.toUpperCase(),
      title: 'WhatsApp order',
      currency: 'USD',
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toMatchObject({
      title: 'WhatsApp order',
      status: 'draft',
      source: 'manual',
      currency: 'USD',
      client: { id: client.id },
      assigned_officer: null,
    });
    expect(await auditCount(res.body.id as string, 'project.create')).toBe(1);
    // The client sees it in their portal.
    const mine = await api.get(`/api/v1/projects/${res.body.id}`).set(client.auth);
    expect(mine.status).toBe(200);
  });

  it('creates it submitted with a history row and an internal note', async () => {
    const res = await adminPost(admin, '/projects', {
      client_user_id: client.id,
      title: 'Phone order',
      submit: true,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const id = res.body.id as string;
    expect(res.body.status).toBe('submitted');
    expect(res.body.submitted_at).not.toBeNull();
    const history = await prisma.status_history.findFirstOrThrow({
      where: { entity_type: 'project', entity_id: id },
    });
    expect(history).toMatchObject({
      from_status: null,
      to_status: 'submitted',
      changed_by: admin.id,
    });
    const note = await prisma.internal_notes.findFirstOrThrow({
      where: { entity_type: 'project', entity_id: id },
    });
    expect(note.body).toBe(STAFF_CREATED_NOTE);
    // Internal notes never reach the client.
    const mine = await api.get(`/api/v1/projects/${id}`).set(client.auth);
    expect(JSON.stringify(mine.body)).not.toContain('terms not accepted');
  });

  it('makes an own-scope officer the officer of the project they create', async () => {
    const res = await adminPost(officerOwn, '/projects', {
      client_user_id: client.id,
      title: 'Mine',
    });
    expect(res.body.assigned_officer).toMatchObject({ id: officerOwn.id });
    const detail = await adminGet(officerOwn, `/projects/${res.body.id}`);
    expect(detail.status).toBe(200);
    // Prompt B8: they are one of its officers, assigned by themselves.
    expect(detail.body.officers).toEqual([expect.objectContaining({ user_id: officerOwn.id })]);
  });

  it('rejects unknown clients, staff accounts and bad bodies', async () => {
    for (const body of [
      { client_user_id: randomUUID(), title: 'x' },
      { client_user_id: admin.id, title: 'x' },
      { client_email: 'nobody@example.test', title: 'x' },
    ]) {
      expectError(await adminPost(admin, '/projects', body), 422, 'CLIENT_NOT_FOUND');
    }
    for (const body of [
      { title: 'No client' },
      { client_user_id: client.id, client_email: client.email, title: 'Both' },
      { client_user_id: client.id },
      { client_user_id: client.id, title: 'x', source: 'web' },
    ]) {
      expectError(await adminPost(admin, '/projects', body), 400, 'VALIDATION_ERROR');
    }
    expectError(
      await adminPost(viewer, '/projects', { client_user_id: client.id, title: 'x' }),
      403,
      'PERMISSION_DENIED',
    );
  });
});

describe('seeing and editing projects', () => {
  it('lists with filters and shows detail without storage keys', async () => {
    const title = `Admin list ${randomUUID().slice(0, 8)}`;
    const { projectId, requestIds } = await submittedProject(client, serviceCode, {
      requests: 2,
      title,
    });
    const list = await adminGet(viewer, `/projects?q=${encodeURIComponent(title)}`);
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    expect(idsOf(list.body.results)).toEqual([projectId]);
    expect(list.body.results[0]).toMatchObject({ request_count: 2, total_amount: '2000.00' });
    expect(
      (await adminGet(viewer, `/projects?q=${encodeURIComponent(title)}&status=queued`)).body.count,
    ).toBe(0);
    expect(
      (await adminGet(viewer, `/projects?q=${encodeURIComponent(title)}&service=${serviceCode}`))
        .body.count,
    ).toBe(1);

    const detail = await adminGet(viewer, `/projects/${projectId}`);
    expect(detail.status).toBe(200);
    expect(idsOf(detail.body.requests)).toEqual(requestIds);
    expect(detail.body.files).toHaveLength(2);
    expect(detail.body).toMatchObject({
      quotes: [],
      invoices: [],
      payments: [],
      conversation_id: null,
    });
    expect(rowsOf(detail.body.history).at(-1)).toMatchObject({ to_status: 'submitted' });
    expect(JSON.stringify(detail.body)).not.toContain('storage_key');
    expectError(await adminGet(viewer, '/projects?sort=title'), 400, 'VALIDATION_ERROR');
  });

  it('edits details with an audit row', async () => {
    const { projectId } = await submittedProject(client, serviceCode);
    const res = await adminPatch(admin, `/projects/${projectId}`, {
      title: 'Renamed by staff',
      purpose: 'media',
      is_confidential: true,
      contact_preference: 'whatsapp',
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ title: 'Renamed by staff', is_confidential: true });
    const audit = await prisma.audit_logs.findFirstOrThrow({
      where: { entity_id: projectId, action: 'project.update' },
    });
    expect(audit.after_data).toMatchObject({ title: 'Renamed by staff' });
    for (const body of [{}, { currency: 'USD' }, { status: 'queued' }, { purpose: 'fun' }]) {
      expectError(await adminPatch(admin, `/projects/${projectId}`, body), 400, 'VALIDATION_ERROR');
    }
    expectError(
      await adminPatch(viewer, `/projects/${projectId}`, { title: 'x' }),
      403,
      'PERMISSION_DENIED',
    );
  });

  it('overrides the status with a reason; its requests move too', async () => {
    const { projectId, requestIds } = await submittedProject(client, serviceCode, { requests: 2 });
    const res = await adminPost(admin, `/projects/${projectId}/status`, {
      to: 'under_review',
      reason: 'Reviewing files',
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.status).toBe('under_review');
    for (const id of requestIds) expect(await statusOf('request', id)).toBe('under_review');

    await adminPost(admin, `/projects/${projectId}/status`, {
      to: 'on_hold',
      reason: 'Client away',
    });
    expectError(
      await adminPost(admin, `/projects/${projectId}/status`, { to: 'submitted', reason: 'Back' }),
      409,
      'INVALID_STATUS_TRANSITION',
    );
    expect(
      (
        await adminPost(admin, `/projects/${projectId}/status`, {
          to: 'under_review',
          reason: 'Back',
        })
      ).status,
    ).toBe(200);
    expectError(
      await adminPost(admin, `/projects/${projectId}/status`, { to: 'under_review' }),
      400,
      'VALIDATION_ERROR',
    );
    const cancelled = await adminPost(admin, `/projects/${projectId}/status`, {
      to: 'cancelled',
      reason: 'Duplicate order',
    });
    expect(cancelled.body).toMatchObject({ status: 'cancelled', cancel_reason: 'Duplicate order' });
  });
});

describe('adding requests', () => {
  it('adds a priced request while the project is open', async () => {
    const { projectId } = await submittedProject(client, serviceCode);
    const file = await prisma.files.findFirstOrThrow({ where: { project_id: projectId } });
    const res = await adminPost(admin, `/projects/${projectId}/service-requests`, {
      file_id: file.id,
      service: serviceCode,
      source_language: 'en',
      target_language: 'ny',
      quantity: 5,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toMatchObject({
      status: 'submitted',
      quantity: '5',
      line_total: '500.00',
      estimated_by_system: true,
      deadline_shorter_than_turnaround: false,
    });
    // Prompt B8: due on created_at + the turnaround hours (no project deadline).
    expect(res.body.due_at).not.toBeNull();
    expect(res.body.due_at).toBe(res.body.standard_due_at);
    const project = await prisma.projects.findUniqueOrThrow({ where: { id: projectId } });
    expect(project.total_amount.toFixed(2)).toBe('1500.00');
    expect(await auditCount(res.body.id as string, 'service_request.create')).toBe(1);

    // Same validation and pricing as the client wizard.
    expectError(
      await adminPost(admin, `/projects/${projectId}/service-requests`, {
        file_id: file.id,
        service: 'no_such_service',
        source_language: 'ny',
        quantity: 5,
      }),
      422,
      'SERVICE_NOT_AVAILABLE',
    );
    expectError(
      await adminPost(admin, `/projects/${projectId}/service-requests`, { service: serviceCode }),
      400,
      'VALIDATION_ERROR',
    );

    await prisma.projects.update({ where: { id: projectId }, data: { status: 'queued' } });
    expectError(
      await adminPost(admin, `/projects/${projectId}/service-requests`, {
        file_id: file.id,
        service: serviceCode,
        source_language: 'ny',
        quantity: 5,
      }),
      409,
      'PROJECT_NOT_OPEN',
    );
  });

  it('needs requests:create (requests:edit is not enough)', async () => {
    const { projectId, fileIds } = await submittedProject(client, serviceCode);
    const editor = await staffWith(['requests:view', 'requests:edit']);
    const denied = expectError(
      await adminPost(editor, `/projects/${projectId}/service-requests`, {
        file_id: fileIds[0],
        service: serviceCode,
        source_language: 'ny',
        quantity: 5,
      }),
      403,
      'PERMISSION_DENIED',
    );
    expect(denied.details).toEqual({ permission: 'requests:create' });
  });
});

describe('staff uploads', () => {
  it('starts and completes an upload for the client; the file is readable by staff', async () => {
    const { projectId } = await submittedProject(client, serviceCode);
    const started = await adminPost(admin, `/projects/${projectId}/files`, uploadBody());
    expect(started.status, JSON.stringify(started.body)).toBe(201);
    expect(JSON.stringify(started.body)).not.toContain('storage_key');
    const fileId = started.body.file_id as string;
    const etag = await putPart(started.body.parts[0].url as string, Buffer.from('hello audio'));
    const done = await api
      .post(`/api/v1/uploads/${fileId}/complete`)
      .set(admin.auth)
      .send({ parts: [{ part_number: 1, etag }] });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    const row = await prisma.files.findUniqueOrThrow({ where: { id: fileId } });
    expect(row).toMatchObject({ project_id: projectId, uploaded_by: admin.id, kind: 'source' });
    expect(await auditCount(fileId, 'file.upload_start')).toBe(1);

    // The client sees the file in their project; staff with files:download read it.
    expect((await api.get(`/api/v1/files/${fileId}`).set(client.auth)).status).toBe(200);
    const reader = await staffWith(['files:download']);
    expect((await api.get(`/api/v1/files/${fileId}`).set(reader.auth)).status).toBe(200);
  });

  it('lets an own-scope officer read files of assigned projects only', async () => {
    const { projectId, fileIds } = await submittedProject(client, serviceCode);
    const ownReader = await staffWith(['files:download'], 'own');
    expectError(await api.get(`/api/v1/files/${fileIds[0]}`).set(ownReader.auth), 404, 'NOT_FOUND');
    await assignOfficer(projectId, ownReader.id);
    expect((await api.get(`/api/v1/files/${fileIds[0]}`).set(ownReader.auth)).status).toBe(200);
  });

  it('allows only source and reference files, in scope, with requests:edit', async () => {
    const { projectId } = await submittedProject(client, serviceCode);
    for (const kind of ['deliverable', 'attachment', 'proof']) {
      expectError(
        await adminPost(admin, `/projects/${projectId}/files`, uploadBody({ kind })),
        400,
        'VALIDATION_ERROR',
      );
    }
    expectError(
      await adminPost(admin, `/projects/${projectId}/files`, uploadBody({ project_id: projectId })),
      400,
      'VALIDATION_ERROR',
    );
    expectError(
      await adminPost(officerOwn, `/projects/${projectId}/files`, uploadBody()),
      404,
      'NOT_FOUND',
    );
    expectError(
      await adminPost(viewer, `/projects/${projectId}/files`, uploadBody()),
      403,
      'PERMISSION_DENIED',
    );
  });

  it('accepts staff on POST /uploads for projects in their scope', async () => {
    const { projectId } = await submittedProject(client, serviceCode);
    const uploader = await staffWith(['requests:create'], 'own');
    const direct = () =>
      api
        .post('/api/v1/uploads')
        .set(uploader.auth)
        .send({ ...uploadBody(), project_id: projectId });
    expectError(await direct(), 404, 'NOT_FOUND');
    await assignOfficer(projectId, uploader.id);
    expect((await direct()).status).toBe(201);
  });
});

describe('scope own', () => {
  it('lists only projects the officer is assigned to', async () => {
    const { projectId } = await submittedProject(client, serviceCode);
    expectError(await adminGet(officerOwn, `/projects/${projectId}`), 404, 'NOT_FOUND');
    await assignOfficer(projectId, officerOwn.id);
    expect((await adminGet(officerOwn, `/projects/${projectId}`)).status).toBe(200);
    const list = await adminGet(officerOwn, '/projects?page_size=100');
    expect(idsOf(list.body.results)).toContain(projectId);
  });
});
