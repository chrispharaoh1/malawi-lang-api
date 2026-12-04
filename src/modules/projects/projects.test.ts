import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { expectError } from '../../../tests/helpers/auth.js';
import { createOrganisation } from '../../../tests/helpers/files.js';
import {
  addRequestApi,
  createProjectApi,
  newClient,
  pricedService,
  relogin,
  sourceFile,
  verifyEmail,
  type Client,
} from '../../../tests/helpers/projects.js';
import { createUserWithRoles } from '../../../tests/helpers/staff.js';
import { app } from '../../app.js';
import { prisma } from '../../lib/prisma.js';

const api = request(app);
const future = () => new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();

let owner: Client;
let orgMate: Client;
let stranger: Client;
let serviceCode: string;

beforeAll(async () => {
  owner = await newClient();
  orgMate = await newClient();
  stranger = await newClient();
  await createOrganisation([owner.id, orgMate.id]);
  await relogin(owner);
  await relogin(orgMate);
  serviceCode = (await pricedService()).code;
});
afterAll(async () => {
  await prisma.$disconnect();
});

/** A draft with one priced request (10 minutes) on a clean, complete source file. */
async function draftWithRequest(client: Client = owner, body: object = {}) {
  const project = await createProjectApi(client, body);
  expect(project.status, JSON.stringify(project.body)).toBe(201);
  const file = await sourceFile(project.body.id as string, client.id);
  const req = await addRequestApi(client, project.body.id as string, {
    file_id: file.id,
    service: serviceCode,
    source_language: 'ny',
    quantity: 10,
  });
  expect(req.status, JSON.stringify(req.body)).toBe(201);
  return {
    projectId: project.body.id as string,
    fileId: file.id,
    requestId: req.body.id as string,
  };
}

const submit = (
  client: Client,
  projectId: string,
  body: object = { accept_terms: true, terms_version: '2026-01' },
) => api.post(`/api/v1/projects/${projectId}/submit`).set(client.auth).send(body);

describe('POST /projects', () => {
  it('creates a draft for the user and their organisation', async () => {
    const res = await createProjectApi(owner, {
      description: 'Ten interviews',
      purpose: 'media',
      deadline_at: future(),
      is_confidential: true,
      contact_preference: 'whatsapp',
      currency: 'USD',
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toMatchObject({
      title: 'Radio interviews',
      status: 'draft',
      status_label: 'Draft',
      progress: 0,
      currency: 'USD',
      total_amount: '0.00',
      source: 'web',
      is_owner: true,
      purpose: 'media',
    });
    expect(res.body.reference).toMatch(/^PRJ/);
    const row = await prisma.projects.findUniqueOrThrow({ where: { id: res.body.id as string } });
    expect(row.client_user_id).toBe(owner.id);
    expect(row.organisation_id).not.toBeNull();
  });

  it('rejects invalid input, past deadlines and unknown fields', async () => {
    for (const body of [
      { title: '' },
      { deadline_at: '2020-01-01T00:00:00Z' },
      { purpose: 'fun' },
      { contact_preference: 'pigeon' },
      { currency: 'EUR' },
      { status: 'submitted' },
    ]) {
      expectError(await createProjectApi(owner, body), 400, 'VALIDATION_ERROR');
    }
  });

  it('401 without sign-in; 403 for staff and linguists', async () => {
    expectError(await api.post('/api/v1/projects').send({ title: 'x' }), 401, 'UNAUTHORIZED');
    const staff = await createUserWithRoles(['officer']);
    expectError(await api.get('/api/v1/projects').set(staff.auth), 403, 'CLIENT_ONLY');
    const linguist = await createUserWithRoles(['linguist'], 'linguist');
    expectError(
      await api.post('/api/v1/projects').set(linguist.auth).send({ title: 'x' }),
      403,
      'CLIENT_ONLY',
    );
  });
});

describe('GET /projects and /projects/{id}', () => {
  it('lists with status and q filters; org members see org projects; others get 404', async () => {
    const title = `Findable ${crypto.randomUUID().slice(0, 6)}`;
    const created = await createProjectApi(owner, { title });

    const byQ = await api.get(`/api/v1/projects?q=${encodeURIComponent(title)}`).set(owner.auth);
    expect(byQ.status).toBe(200);
    expect((byQ.body.results as { id: string }[]).map((p) => p.id)).toEqual([created.body.id]);
    const byRef = await api.get(`/api/v1/projects?q=${created.body.reference}`).set(owner.auth);
    expect(byRef.body.results).toHaveLength(1);

    const drafts = await api.get('/api/v1/projects?status=draft&page_size=100').set(owner.auth);
    expect((drafts.body.results as { status: string }[]).every((p) => p.status === 'draft')).toBe(
      true,
    );
    const none = await api
      .get(`/api/v1/projects?status=completed&q=${encodeURIComponent(title)}`)
      .set(owner.auth);
    expect(none.body.results).toHaveLength(0);

    const mate = await api.get(`/api/v1/projects?q=${encodeURIComponent(title)}`).set(orgMate.auth);
    expect(mate.body.results).toHaveLength(1);
    expect(mate.body.results[0].is_owner).toBe(false);
    const strangerList = await api
      .get(`/api/v1/projects?q=${encodeURIComponent(title)}`)
      .set(stranger.auth);
    expect(strangerList.body.results).toHaveLength(0);

    expect((await api.get(`/api/v1/projects/${created.body.id}`).set(orgMate.auth)).status).toBe(
      200,
    );
    expectError(
      await api.get(`/api/v1/projects/${created.body.id}`).set(stranger.auth),
      404,
      'NOT_FOUND',
    );
  });

  it('filters by created date (from / to) and rejects bad filters', async () => {
    const today = new Date().toISOString().slice(0, 10);
    const res = await api.get(`/api/v1/projects?from=2000-01-01&to=2000-01-02`).set(owner.auth);
    expect(res.body.results).toHaveLength(0);
    const recent = await api.get(`/api/v1/projects?from=2000-01-01`).set(owner.auth);
    expect(recent.body.count).toBeGreaterThan(0);
    expect(today).toMatch(/^\d{4}-/);
    expectError(
      await api.get('/api/v1/projects?status=nope').set(owner.auth),
      400,
      'VALIDATION_ERROR',
    );
    expectError(
      await api.get('/api/v1/projects?from=2026-02-01&to=2026-01-01').set(owner.auth),
      400,
      'VALIDATION_ERROR',
    );
  });

  it('detail has the service requests with file, price and progress', async () => {
    const { projectId, requestId } = await draftWithRequest();
    const res = await api.get(`/api/v1/projects/${projectId}`).set(owner.auth);
    expect(res.status).toBe(200);
    expect(res.body.total_amount).toBe('1000.00');
    expect(res.body.service_requests).toHaveLength(1);
    expect(res.body.service_requests[0]).toMatchObject({
      id: requestId,
      status: 'draft',
      service: { code: serviceCode },
      source_language: 'ny',
      file: { name: 'interview.mp3', size_bytes: 2048 },
      quantity: '10',
      unit_price: '100',
      line_total: '1000.00',
      currency: 'MWK',
    });
    expect(res.body.timeline).toEqual([]);
  });
});

describe('PATCH and DELETE /projects/{id}', () => {
  it('a draft can change everything; a new currency re-prices the requests', async () => {
    const { projectId } = await draftWithRequest();
    const res = await api
      .patch(`/api/v1/projects/${projectId}`)
      .set(owner.auth)
      .send({
        title: 'New title',
        purpose: 'research',
        is_confidential: true,
        currency: 'USD',
        deadline_at: future(),
      });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ title: 'New title', currency: 'USD', total_amount: '20.00' });
    const [req] = await prisma.service_requests.findMany({ where: { project_id: projectId } });
    expect(req).toMatchObject({ currency: 'USD' });
    expect(req.line_total.toString()).toBe('20');
  });

  it('after submit only description and contact_preference can change', async () => {
    const { projectId } = await draftWithRequest();
    await verifyEmail(owner.id);
    expect((await submit(owner, projectId)).status).toBe(200);
    const ok = await api
      .patch(`/api/v1/projects/${projectId}`)
      .set(owner.auth)
      .send({ description: 'Updated notes', contact_preference: 'sms' });
    expect(ok.status).toBe(200);
    const locked = expectError(
      await api.patch(`/api/v1/projects/${projectId}`).set(owner.auth).send({ title: 'No' }),
      409,
      'FIELD_LOCKED',
    );
    expect(locked.details).toMatchObject({ fields: ['title'] });
  });

  it('org members get 403 PROJECT_OWNER_ONLY; strangers 404', async () => {
    const { projectId } = await draftWithRequest();
    const patch = (who: Client) =>
      api.patch(`/api/v1/projects/${projectId}`).set(who.auth).send({ title: 'Mine now' });
    expectError(await patch(orgMate), 403, 'PROJECT_OWNER_ONLY');
    expectError(await patch(stranger), 404, 'NOT_FOUND');
    expectError(
      await api.delete(`/api/v1/projects/${projectId}`).set(orgMate.auth),
      403,
      'PROJECT_OWNER_ONLY',
    );
    expectError(await submit(orgMate, projectId), 403, 'PROJECT_OWNER_ONLY');
    expectError(
      await api
        .post(`/api/v1/projects/${projectId}/cancel`)
        .set(orgMate.auth)
        .send({ reason: 'Not needed' }),
      403,
      'PROJECT_OWNER_ONLY',
    );
  });

  it('deletes drafts only (soft delete)', async () => {
    const draft = await createProjectApi(owner);
    expect((await api.delete(`/api/v1/projects/${draft.body.id}`).set(owner.auth)).status).toBe(
      204,
    );
    const row = await prisma.projects.findUniqueOrThrow({ where: { id: draft.body.id as string } });
    expect(row.deleted_at).not.toBeNull();
    expectError(
      await api.get(`/api/v1/projects/${draft.body.id}`).set(owner.auth),
      404,
      'NOT_FOUND',
    );

    const { projectId } = await draftWithRequest();
    await verifyEmail(owner.id);
    await submit(owner, projectId);
    expectError(
      await api.delete(`/api/v1/projects/${projectId}`).set(owner.auth),
      409,
      'PROJECT_NOT_DRAFT',
    );
  });
});

describe('POST /projects/{id}/submit', () => {
  it('403 EMAIL_NOT_VERIFIED for an unverified email', async () => {
    const fresh = await newClient();
    const { projectId } = await draftWithRequest(fresh);
    expectError(await submit(fresh, projectId), 403, 'EMAIL_NOT_VERIFIED');
  });

  it('needs at least one service request and ready files', async () => {
    const client = await newClient();
    await verifyEmail(client.id);
    const empty = await createProjectApi(client);
    expectError(await submit(client, empty.body.id as string), 422, 'PROJECT_HAS_NO_REQUESTS');

    const { projectId, fileId } = await draftWithRequest(client);
    await prisma.files.update({ where: { id: fileId }, data: { upload_status: 'uploading' } });
    const notReady = expectError(await submit(client, projectId), 422, 'FILES_NOT_READY');
    expect(JSON.stringify(notReady.details)).toContain(fileId);

    await prisma.files.update({
      where: { id: fileId },
      data: { upload_status: 'complete', scan_status: 'infected' },
    });
    expectError(await submit(client, projectId), 422, 'FILES_NOT_READY');
    expect((await prisma.projects.findUniqueOrThrow({ where: { id: projectId } })).status).toBe(
      'draft',
    );
  });

  it('submits: re-prices, records terms, writes history and audit; a second submit is 409', async () => {
    const client = await newClient();
    await verifyEmail(client.id);
    const { projectId, requestId } = await draftWithRequest(client);
    // A stale price must be recalculated on submit.
    await prisma.service_requests.update({
      where: { id: requestId },
      data: { line_total: 1, unit_price: 1 },
    });
    await prisma.projects.update({ where: { id: projectId }, data: { total_amount: 1 } });

    expectError(
      await submit(client, projectId, { accept_terms: false, terms_version: '2026-01' }),
      400,
      'VALIDATION_ERROR',
    );

    const res = await submit(client, projectId);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ status: 'submitted', total_amount: '1000.00', progress: 10 });
    expect(res.body.submitted_at).not.toBeNull();
    expect(res.body.service_requests[0]).toMatchObject({
      status: 'submitted',
      line_total: '1000.00',
    });
    expect(res.body.timeline[0]).toMatchObject({
      entity_type: 'project',
      from_status: 'draft',
      to_status: 'submitted',
      label: 'Project: Submitted',
      changed_by: 'you',
    });

    const consent = await prisma.consent_records.findMany({ where: { project_id: projectId } });
    expect(consent).toHaveLength(1);
    expect(consent[0]).toMatchObject({ consent_type: 'terms', granted: true, user_id: client.id });
    expect(consent[0].evidence).toMatchObject({ version: '2026-01', source: 'project_submit' });
    expect(
      await prisma.audit_logs.count({ where: { entity_id: projectId, action: 'project.submit' } }),
    ).toBe(1);

    const again = expectError(await submit(client, projectId), 409, 'INVALID_STATUS_TRANSITION');
    expect(again.details).toMatchObject({ from: 'submitted', to: 'submitted' });
    expect(await prisma.consent_records.count({ where: { project_id: projectId } })).toBe(1);
  });
});

describe('POST /projects/{id}/cancel', () => {
  it('cancels drafts and submitted projects with their requests', async () => {
    const { projectId, requestId } = await draftWithRequest();
    expectError(
      await api.post(`/api/v1/projects/${projectId}/cancel`).set(owner.auth).send({}),
      400,
      'VALIDATION_ERROR',
    );
    const res = await api
      .post(`/api/v1/projects/${projectId}/cancel`)
      .set(owner.auth)
      .send({ reason: 'Budget moved' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({
      status: 'cancelled',
      cancel_reason: 'Budget moved',
      progress: null,
    });
    expect(res.body.cancelled_at).not.toBeNull();
    expect(
      (await prisma.service_requests.findUniqueOrThrow({ where: { id: requestId } })).status,
    ).toBe('cancelled');
    expect(
      await prisma.audit_logs.count({ where: { entity_id: projectId, action: 'project.cancel' } }),
    ).toBe(1);

    expectError(
      await api
        .post(`/api/v1/projects/${projectId}/cancel`)
        .set(owner.auth)
        .send({ reason: 'Again' }),
      409,
      'INVALID_STATUS_TRANSITION',
    );
  });

  it('cannot cancel once a quote is sent', async () => {
    const { projectId } = await draftWithRequest();
    await prisma.projects.update({ where: { id: projectId }, data: { status: 'quote_sent' } });
    expectError(
      await api
        .post(`/api/v1/projects/${projectId}/cancel`)
        .set(owner.auth)
        .send({ reason: 'Too late' }),
      409,
      'INVALID_STATUS_TRANSITION',
    );
  });
});

describe('timeline and summary', () => {
  it('timeline lists project and request history newest first', async () => {
    const client = await newClient();
    await verifyEmail(client.id);
    const { projectId } = await draftWithRequest(client);
    await submit(client, projectId);
    await api
      .post(`/api/v1/projects/${projectId}/cancel`)
      .set(client.auth)
      .send({ reason: 'Changed plans' });
    const res = await api.get(`/api/v1/projects/${projectId}/timeline`).set(client.auth);
    expect(res.status).toBe(200);
    const entries = res.body.results as {
      entity_type: string;
      to_status: string;
      reason: string | null;
    }[];
    expect(entries.map((e) => `${e.entity_type}:${e.to_status}`)).toEqual(
      expect.arrayContaining([
        'project:submitted',
        'project:cancelled',
        'service_request:cancelled',
      ]),
    );
    expect(entries.at(-1)).toMatchObject({ entity_type: 'project', to_status: 'submitted' });
    expect(entries[0].reason).toBe('Changed plans');
  });

  it('summary: price, payment state, deadline and officer', async () => {
    const { projectId } = await draftWithRequest();
    const res = await api.get(`/api/v1/projects/${projectId}/summary`).set(owner.auth);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      price: { total_amount: '1000.00', currency: 'MWK' },
      payment: { state: 'not_invoiced' },
      assigned_officer: null,
    });

    const officer = await createUserWithRoles(['officer']);
    await prisma.projects.update({
      where: { id: projectId },
      data: { assigned_officer_id: officer.id },
    });
    await prisma.invoices.create({
      data: {
        project_id: projectId,
        client_user_id: owner.id,
        status: 'partially_paid',
        currency: 'MWK',
        subtotal: 1000,
        total: 1000,
        amount_paid: 400,
      },
    });
    const later = await api.get(`/api/v1/projects/${projectId}/summary`).set(owner.auth);
    expect(later.body.payment).toMatchObject({
      state: 'partially_paid',
      total: '1000.00',
      amount_paid: '400.00',
      balance: '600.00',
    });
    expect(later.body.assigned_officer).toEqual({ name: 'Test staff' });
    expectError(
      await api.get(`/api/v1/projects/${projectId}/summary`).set(stranger.auth),
      404,
      'NOT_FOUND',
    );
  });

  it('on hold keeps the earlier progress', async () => {
    const client = await newClient();
    await verifyEmail(client.id);
    const { projectId } = await draftWithRequest(client);
    await submit(client, projectId);
    await prisma.$transaction(async (tx) => {
      const { changeStatus } = await import('../../services/status-machine.js');
      await changeStatus(tx, 'project', projectId, 'under_review', {
        actorId: null,
        actor: 'system',
      });
      await changeStatus(tx, 'project', projectId, 'on_hold', { actorId: null, actor: 'staff' });
    });
    const res = await api.get(`/api/v1/projects/${projectId}`).set(client.auth);
    expect(res.body).toMatchObject({ status: 'on_hold', progress: 20 });
  });
});
