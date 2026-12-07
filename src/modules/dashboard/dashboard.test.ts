import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { expectError } from '../../../tests/helpers/auth.js';
import {
  createProjectApi,
  newClient,
  sourceFile,
  type Client,
} from '../../../tests/helpers/projects.js';
import { createUserWithRoles } from '../../../tests/helpers/staff.js';
import { app } from '../../app.js';
import { prisma } from '../../lib/prisma.js';

const api = request(app);

let client: Client;
let other: Client;

beforeAll(async () => {
  client = await newClient();
  other = await newClient();
});
afterAll(async () => {
  await prisma.$disconnect();
});

async function project(status: string, owner: Client = client) {
  const id = (await createProjectApi(owner)).body.id as string;
  if (status !== 'draft') await prisma.projects.update({ where: { id }, data: { status } });
  return id;
}

describe('GET /dashboard/client', () => {
  it('counts by status, lists active and recent projects and items needing attention', async () => {
    await project('draft');
    await project('draft');
    const inProgress = await project('in_progress');
    await project('completed');
    await project('cancelled');
    const quoted = await project('quote_sent');
    await project('in_progress', other);

    await prisma.quotes.create({
      data: {
        project_id: quoted,
        status: 'sent',
        currency: 'MWK',
        total: 5000,
        sent_at: new Date(),
      },
    });
    await prisma.quotes.create({
      data: { project_id: quoted, version: 2, status: 'draft', currency: 'MWK' },
    });
    const invoice = await prisma.invoices.create({
      data: {
        project_id: inProgress,
        client_user_id: client.id,
        status: 'issued',
        currency: 'MWK',
        subtotal: 3000,
        total: 3000,
        amount_paid: 1000,
      },
    });
    const service = await prisma.services.findUniqueOrThrow({ where: { code: 'transcription' } });
    const req = await prisma.service_requests.create({
      data: {
        project_id: inProgress,
        service_id: service.id,
        unit: 'audio_minute',
        status: 'delivered',
      },
    });
    const file = await sourceFile(inProgress, client.id);
    const deliverable = await prisma.deliverables.create({
      data: {
        service_request_id: req.id,
        file_id: file.id,
        format: 'docx',
        status: 'delivered',
        delivered_at: new Date(),
      },
    });

    const res = await api.get('/api/v1/dashboard/client').set(client.auth);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.counts).toMatchObject({ total: 6 });
    expect(res.body.counts.by_status).toMatchObject({
      draft: 2,
      in_progress: 1,
      completed: 1,
      cancelled: 1,
      quote_sent: 1,
      delivered: 0,
    });

    const active = res.body.active_projects as { id: string; status: string; progress: number }[];
    expect(active.map((p) => p.status).sort()).toEqual(['in_progress', 'quote_sent']);
    // In progress: the average of its requests (one delivered request = 90%).
    expect(active.find((p) => p.id === inProgress)?.progress).toBe(90);
    expect(res.body.recent_projects).toHaveLength(5);

    expect(res.body.attention.quotes_awaiting_decision).toHaveLength(1);
    expect(res.body.attention.quotes_awaiting_decision[0]).toMatchObject({
      total: '5000.00',
      project: { id: quoted },
    });
    expect(res.body.attention.unpaid_invoices).toEqual([
      expect.objectContaining({ id: invoice.id, balance: '2000.00', status: 'issued' }),
    ]);
    expect(res.body.attention.deliverables_to_review).toEqual([
      expect.objectContaining({
        id: deliverable.id,
        format: 'docx',
        project: expect.objectContaining({ id: inProgress }),
      }),
    ]);

    const empty = await api.get('/api/v1/dashboard/client').set((await newClient()).auth);
    expect(empty.body.counts.total).toBe(0);
    expect(empty.body.attention).toEqual({
      quotes_awaiting_decision: [],
      unpaid_invoices: [],
      revisions_awaiting_answer: [],
      deliverables_to_review: [],
    });
  });

  it('401 without sign-in; 403 for staff', async () => {
    expectError(await api.get('/api/v1/dashboard/client'), 401, 'UNAUTHORIZED');
    const staff = await createUserWithRoles(['officer']);
    expectError(await api.get('/api/v1/dashboard/client').set(staff.auth), 403, 'CLIENT_ONLY');
  });
});
