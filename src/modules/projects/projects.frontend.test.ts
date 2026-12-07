import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { expectError } from '../../../tests/helpers/auth.js';
import { invoicedProject, quotedProject } from '../../../tests/helpers/billing.js';
import { deliveredProject } from '../../../tests/helpers/deliverables.js';
import { clearSetting, setSetting } from '../../../tests/helpers/linguists.js';
import {
  addRequestApi,
  createProjectApi,
  newClient,
  pricedService,
  sourceFile,
  verifyEmail,
  type Client,
} from '../../../tests/helpers/projects.js';
import { auditCount } from '../../../tests/helpers/staff.js';
import { app } from '../../app.js';
import { prisma } from '../../lib/prisma.js';

const api = request(app);

let client: Client;
let stranger: Client;
let serviceCode: string;

beforeAll(async () => {
  client = await newClient();
  stranger = await newClient();
  await verifyEmail(client.id);
  serviceCode = (await pricedService()).code;
});
afterAll(async () => {
  await prisma.$disconnect();
});

type Row = {
  id: string;
  services: { code: string; name: string }[];
  unread_message_count: number;
  allowed_actions: string[];
};
const listProjects = (c: Client, query = '') =>
  api.get(`/api/v1/projects?page_size=100${query}`).set(c.auth);
const rowOf = (body: { results: Row[] }, id: string) => body.results.find((r) => r.id === id);

describe('GET /projects: services, unread messages and allowed actions', () => {
  it('shows services, the unread count and the allowed actions; filters by service', async () => {
    const created = await createProjectApi(client);
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const projectId = created.body.id as string;
    const file = await sourceFile(projectId, client.id);
    const added = await addRequestApi(client, projectId, {
      file_id: file.id,
      service: serviceCode,
      source_language: 'ny',
      quantity: 5,
    });
    expect(added.status, JSON.stringify(added.body)).toBe(201);

    // Two messages from the team, one read already.
    const conversation = await prisma.conversations.create({
      data: { conversation_type: 'project', project_id: projectId },
      select: { id: true },
    });
    const staffSender = await newClient();
    await prisma.messages.create({
      data: {
        conversation_id: conversation.id,
        sender_id: staffSender.id,
        body: 'Old',
        created_at: new Date(Date.now() - 3_600_000),
      },
    });
    await prisma.conversation_participants.create({
      data: {
        conversation_id: conversation.id,
        user_id: client.id,
        last_read_at: new Date(Date.now() - 1_800_000),
      },
    });
    await prisma.messages.createMany({
      data: [
        { conversation_id: conversation.id, sender_id: staffSender.id, body: 'New' },
        { conversation_id: conversation.id, sender_id: client.id, body: 'Mine' },
        {
          conversation_id: conversation.id,
          sender_id: staffSender.id,
          body: 'Staff note',
          message_type: 'internal',
        },
      ],
    });

    const res = await listProjects(client);
    expect(res.status).toBe(200);
    const row = rowOf(res.body, projectId)!;
    expect(row.services.map((s) => s.code)).toEqual([serviceCode]);
    expect(row.unread_message_count).toBe(1);
    expect(row.allowed_actions).toEqual(
      expect.arrayContaining(['edit', 'delete', 'add_service', 'submit', 'cancel']),
    );
    expect(row.allowed_actions).not.toContain('pay_invoice');

    const detail = await api.get(`/api/v1/projects/${projectId}`).set(client.auth);
    expect(detail.body.unread_message_count).toBe(1);
    expect(detail.body.allowed_actions).toEqual(row.allowed_actions);

    const filtered = await listProjects(client, `&service=${serviceCode}`);
    expect(rowOf(filtered.body, projectId)).toBeDefined();
    const other = await listProjects(client, '&service=voice_over');
    expect(rowOf(other.body, projectId)).toBeUndefined();
  });

  it('offers accept, decline and change requests for a sent quote; pay for an invoice', async () => {
    const quoted = await quotedProject(client, serviceCode);
    const invoiced = await invoicedProject(client, serviceCode);
    const res = await listProjects(client);
    expect(rowOf(res.body, quoted.projectId)!.allowed_actions).toEqual(
      expect.arrayContaining(['accept_quote', 'decline_quote', 'request_quote_changes']),
    );
    expect(rowOf(res.body, invoiced.projectId)!.allowed_actions).toContain('pay_invoice');
    expect(rowOf(res.body, invoiced.projectId)!.allowed_actions).not.toContain('submit');
  });

  it('rejects an invalid service filter; 401 without sign-in', async () => {
    expectError(await listProjects(client, '&service=bad%20code!'), 400, 'VALIDATION_ERROR');
    expectError(await api.get('/api/v1/projects'), 401, 'UNAUTHORIZED');
  });
});

describe('optional Idempotency-Key', () => {
  it('replays the same key and body; another body with the same key is refused', async () => {
    const key = randomUUID();
    const send = (body: object) =>
      api.post('/api/v1/projects').set(client.auth).set('Idempotency-Key', key).send(body);
    const first = await send({ title: 'Idempotent project' });
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    const again = await send({ title: 'Idempotent project' });
    expect(again.status).toBe(201);
    expect(again.headers['idempotent-replayed']).toBe('true');
    expect(again.body.id).toBe(first.body.id);
    expect(
      await prisma.projects.count({ where: { client_user_id: client.id, title: 'Idempotent project' } }),
    ).toBe(1);

    expectError(await send({ title: 'Something else' }), 422, 'IDEMPOTENCY_KEY_REUSED');
  });

  it('keys are per user, and an invalid key is refused', async () => {
    const key = randomUUID();
    const mine = await api
      .post('/api/v1/projects')
      .set(client.auth)
      .set('Idempotency-Key', key)
      .send({ title: 'Per user' });
    const theirs = await api
      .post('/api/v1/projects')
      .set(stranger.auth)
      .set('Idempotency-Key', key)
      .send({ title: 'Per user' });
    expect(theirs.status).toBe(201);
    expect(theirs.body.id).not.toBe(mine.body.id);
    expectError(
      await api.post('/api/v1/projects').set(client.auth).set('Idempotency-Key', 'x').send({ title: 'T' }),
      400,
      'IDEMPOTENCY_KEY_INVALID',
    );
  });

  it('quote decline replays instead of failing the second time', async () => {
    const { quote } = await quotedProject(client, serviceCode);
    const key = randomUUID();
    const decline = () =>
      api
        .post(`/api/v1/quotes/${quote.id}/decline`)
        .set(client.auth)
        .set('Idempotency-Key', key)
        .send({ reason: 'Too expensive for us' });
    const first = await decline();
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    const second = await decline();
    expect(second.status).toBe(200);
    expect(second.headers['idempotent-replayed']).toBe('true');
  });
});

describe('submit with files not yet virus-scanned', () => {
  it('422 FILES_PENDING_SCAN unless files.allow_unscanned_submit is on', async () => {
    const created = await createProjectApi(client);
    const projectId = created.body.id as string;
    const file = await sourceFile(projectId, client.id, { scanStatus: 'pending' });
    const added = await addRequestApi(client, projectId, {
      file_id: file.id,
      service: serviceCode,
      source_language: 'ny',
      quantity: 5,
    });
    expect(added.status, JSON.stringify(added.body)).toBe(201);
    const submit = () =>
      api
        .post(`/api/v1/projects/${projectId}/submit`)
        .set(client.auth)
        .send({ accept_terms: true, terms_version: '2026-01' });

    await setSetting('files.allow_unscanned_submit', false);
    try {
      const refused = expectError(await submit(), 422, 'FILES_PENDING_SCAN');
      expect(JSON.stringify(refused.details)).toContain(file.id);
      await setSetting('files.allow_unscanned_submit', true);
      const ok = await submit();
      expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    } finally {
      await clearSetting('files.allow_unscanned_submit');
    }
  });
});

describe('POST /quotes/{id}/request-changes', () => {
  it('records the request with an audit entry; the quote stays open', async () => {
    const { quote } = await quotedProject(client, serviceCode);
    const res = await api
      .post(`/api/v1/quotes/${quote.id}/request-changes`)
      .set(client.auth)
      .send({ message: 'Please split the cost per file.' });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.change_request.message).toBe('Please split the cost per file.');
    expect(res.body.quote.status).toBe('sent');
    expect(await auditCount(quote.id, 'quote.request_changes')).toBe(1);
  });

  it('404 for another client; 400 for a short or unknown body', async () => {
    const { quote } = await quotedProject(client, serviceCode);
    expectError(
      await api
        .post(`/api/v1/quotes/${quote.id}/request-changes`)
        .set(stranger.auth)
        .send({ message: 'Please split the cost per file.' }),
      404,
      'NOT_FOUND',
    );
    expectError(
      await api.post(`/api/v1/quotes/${quote.id}/request-changes`).set(client.auth).send({ message: 'Hi' }),
      400,
      'VALIDATION_ERROR',
    );
    expectError(
      await api
        .post(`/api/v1/quotes/${quote.id}/request-changes`)
        .set(client.auth)
        .send({ message: 'Please split the cost per file.', price: 1 }),
      400,
      'VALIDATION_ERROR',
    );
  });
});

describe('GET /invoices?project_id=', () => {
  it('lists only that project\'s invoices; rejects a bad id', async () => {
    const a = await invoicedProject(client, serviceCode);
    const b = await invoicedProject(client, serviceCode);
    const res = await api.get(`/api/v1/invoices?project_id=${a.projectId}`).set(client.auth);
    expect(res.status).toBe(200);
    const ids = (res.body.results as { id: string }[]).map((i) => i.id);
    expect(ids).toEqual([a.invoiceId]);
    expect(ids).not.toContain(b.invoiceId);
    expectError(
      await api.get('/api/v1/invoices?project_id=nope').set(client.auth),
      400,
      'VALIDATION_ERROR',
    );
  });
});

describe('GET /dashboard/client additions', () => {
  it('counts projects completed this month and lists revisions awaiting an answer', async () => {
    const owner = await newClient();
    await verifyEmail(owner.id);
    const delivered = await deliveredProject(owner, serviceCode);
    await prisma.revision_requests.create({
      data: {
        deliverable_id: delivered.deliverable.id,
        requested_by: owner.id,
        summary: 'Fix the speaker names',
      },
    });
    const done = await createProjectApi(owner);
    await prisma.projects.update({
      where: { id: done.body.id as string },
      data: { status: 'completed', completed_at: new Date() },
    });

    const res = await api.get('/api/v1/dashboard/client').set(owner.auth);
    expect(res.status).toBe(200);
    expect(res.body.counts.completed_this_month).toBe(1);
    expect(res.body.attention.revisions_awaiting_answer).toHaveLength(1);
    expect(res.body.attention.revisions_awaiting_answer[0]).toMatchObject({
      status: 'open',
      summary: 'Fix the speaker names',
      project: { id: delivered.projectId },
    });

    const other = await api.get('/api/v1/dashboard/client').set(stranger.auth);
    expect(other.body.attention.revisions_awaiting_answer).toEqual([]);
  });
});

describe('public: status labels, services and config', () => {
  it('GET /public/status-labels lists every project and request status, with fallback', async () => {
    const res = await api.get('/api/v1/public/status-labels').set('Accept-Language', 'ny');
    expect(res.status).toBe(200);
    const types = (res.body.results as { entity_type: string }[]).map((r) => r.entity_type);
    expect(types).toEqual(['project', 'service_request']);
    const project = res.body.results[0] as {
      statuses: { status: string; label: string; label_en: string; label_ny: string | null }[];
    };
    const draft = project.statuses.find((s) => s.status === 'draft')!;
    expect(draft.label).toBe(draft.label_ny ?? draft.label_en);

    const one = await api.get('/api/v1/public/status-labels?entity_type=service_request');
    expect((one.body.results as unknown[]).length).toBe(1);
    expectError(await api.get('/api/v1/public/status-labels?entity_type=quote'), 400, 'VALIDATION_ERROR');
  });

  it('GET /public/services answers in ny with the English text as fallback', async () => {
    const en = await api.get('/api/v1/public/services?page_size=100');
    const ny = await api.get('/api/v1/public/services?page_size=100').set('Accept-Language', 'ny');
    expect(ny.status).toBe(200);
    const enRow = (en.body.results as { code: string; name: string }[]).find((s) => s.code === serviceCode);
    const nyRow = (ny.body.results as { code: string; name: string }[]).find((s) => s.code === serviceCode);
    // No ny text for a test service: the English name is used.
    expect(nyRow?.name).toBe(enRow?.name);
  });

  it('GET /public/config has social links, business hours, tax name and terms version', async () => {
    await setSetting('contact.social_links', { facebook: 'https://facebook.com/example' });
    try {
      const res = await api.get('/api/v1/public/config');
      expect(res.status).toBe(200);
      expect(res.body.social_links).toEqual({ facebook: 'https://facebook.com/example' });
      expect(res.body.business_hours).toMatchObject({ timezone: 'Africa/Blantyre' });
      expect(res.body).toHaveProperty('tax_name');
      expect(res.body).toHaveProperty('tax_rate_percent');
      expect(res.body).toHaveProperty('terms_version');
    } finally {
      await clearSetting('contact.social_links');
    }
  });

  it('GET /public/payment-methods describes each method and rejects a bad currency', async () => {
    const res = await api.get('/api/v1/public/payment-methods');
    expect(res.status).toBe(200);
    expect(res.body.results[0]).toMatchObject({
      code: 'airtel_money',
      flow: 'phone',
      currency: 'MWK',
      requires_payer_phone: true,
      fields: [expect.objectContaining({ name: 'payer_phone', required: true })],
    });
    expectError(await api.get('/api/v1/public/payment-methods?currency=EUR'), 400, 'VALIDATION_ERROR');
  });
});
