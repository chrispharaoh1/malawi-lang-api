import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { makeQuote } from '../../../../scripts/lib/make-quote.js';
import {
  adminGet,
  assignOfficer,
  staffWith,
  submittedProject,
} from '../../../../tests/helpers/admin.js';
import { expectError } from '../../../../tests/helpers/auth.js';
import { TEST_TAX_RATE } from '../../../../tests/helpers/billing.js';
import { newClient, pricedService } from '../../../../tests/helpers/projects.js';
import type { SignedInUser } from '../../../../tests/helpers/staff.js';
import { todayIso } from '../../../common/dates.js';
import { prisma } from '../../../lib/prisma.js';

/*
 * A small prepared data set assigned to one officer whose scope is "own", so the numbers do
 * not depend on other tests sharing the database:
 *   project A (submitted): request 1 overdue (due yesterday), request 2 due in 12 hours;
 *   project B (quote_sent): one request, a sent quote valid for 2 more days;
 *   project D (draft, Prompt B11b): an overdue request, one due in 2 hours and an open task
 *   assigned to the officer. Only projects_by_status counts it; no request figure does.
 */
let officer: SignedInUser;
let admin: SignedInUser;
let projectA: string;
let requestsA: string[];
let quoteId: string;
let draftRequests: string[];

beforeAll(async () => {
  const client = await newClient();
  const serviceCode = (await pricedService()).code;
  [officer, admin] = await Promise.all([
    staffWith(['requests:view', 'tasks:view'], 'own'),
    staffWith(['requests:view', 'tasks:view', 'support:view']),
  ]);
  const a = await submittedProject(client, serviceCode, { requests: 2 });
  const b = await submittedProject(client, serviceCode);
  projectA = a.projectId;
  requestsA = a.requestIds;
  await prisma.service_requests.update({
    where: { id: requestsA[0] },
    data: { due_at: new Date(Date.now() - 86_400_000) },
  });
  await prisma.service_requests.update({
    where: { id: requestsA[1] },
    data: { due_at: new Date(Date.now() + 12 * 3_600_000) },
  });
  quoteId = (await makeQuote(prisma, b.projectId, { taxRatePercent: TEST_TAX_RATE, validDays: 2 }))
    .id;
  // Prompt B8: the officer reaches the projects an admin assigned them to.
  await assignOfficer(a.projectId, officer.id);
  await assignOfficer(b.projectId, officer.id);

  // A draft project: requests of a draft stay "submitted" (status-machine.ts).
  const service = await prisma.services.findUniqueOrThrow({ where: { code: serviceCode } });
  const draft = await prisma.projects.create({
    data: { client_user_id: client.id, title: 'Draft on the dashboard', status: 'draft' },
  });
  const draftRequest = (dueAt: Date) =>
    prisma.service_requests.create({
      data: {
        project_id: draft.id,
        service_id: service.id,
        status: 'submitted',
        unit: 'audio_minute',
        due_at: dueAt,
        assigned_officer_id: officer.id,
      },
    });
  draftRequests = [
    (await draftRequest(new Date(Date.now() - 2 * 86_400_000))).id,
    (await draftRequest(new Date(Date.now() + 2 * 3_600_000))).id,
  ];
  await prisma.tasks.create({
    data: {
      service_request_id: draftRequests[0],
      task_type: 'transcribe',
      status: 'queued',
      assignee_id: officer.id,
    },
  });
  await assignOfficer(draft.id, officer.id);
});
afterAll(async () => {
  await prisma.$disconnect();
});

describe('GET /admin/dashboard', () => {
  it('counts only the officer’s own work', async () => {
    const res = await adminGet(officer, '/dashboard');
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({
      scope: 'own',
      // The draft is still a project of its own status...
      projects_by_status: { submitted: 1, quote_sent: 1, draft: 1 },
      // ...but its requests count nowhere (Prompt B11b).
      requests_by_status: { submitted: 2, quote_sent: 1 },
      submissions: { today: 2, this_week: 2 },
      overdue_requests: 1,
      requests_awaiting_review: 2,
      requests_in_quality_review: 0,
      quotes_awaiting_client: 1,
      unpaid_invoices: [],
      payments_confirmed_this_month: [],
      pending_payment_proofs: 0,
    });
    const series = res.body.submissions_last_14_days as { date: string; submissions: number }[];
    expect(series).toHaveLength(14);
    expect(series.at(-1)).toEqual({ date: todayIso(), submissions: 2 });
    expect(series.slice(0, -1).every((d) => d.submissions === 0)).toBe(true);
  });

  it('works for scope all and rejects query parameters', async () => {
    const res = await adminGet(admin, '/dashboard');
    expect(res.status).toBe(200);
    expect(res.body.scope).toBe('all');
    expect(res.body.overdue_requests).toBeGreaterThanOrEqual(1);
    expectError(await adminGet(admin, '/dashboard?range=7d'), 400, 'VALIDATION_ERROR');
  });
});

describe('GET /admin/dashboard/alerts', () => {
  it('lists overdue, due soon, unassigned and expiring items', async () => {
    const res = await adminGet(officer, '/dashboard/alerts');
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    // A draft's overdue and due-soon requests are left out (Prompt B11b).
    const listed = [...res.body.overdue_requests.items, ...res.body.due_within_24_hours.items].map(
      (r: { id: string }) => r.id,
    );
    expect(listed.some((id) => draftRequests.includes(id))).toBe(false);
    expect(res.body.overdue_requests).toMatchObject({
      count: 1,
      items: [{ id: requestsA[0], project: { id: projectA } }],
    });
    expect(res.body.due_within_24_hours).toMatchObject({ count: 1, items: [{ id: requestsA[1] }] });
    // The projects are assigned, their requests are not.
    expect(res.body.unassigned_requests.count).toBe(3);
    expect(res.body.quotes_expiring_within_3_days).toMatchObject({
      count: 1,
      items: [{ id: quoteId }],
    });
    expect(res.body.payment_proofs_waiting.count).toBe(0);
    expect(res.body.invoices_overdue.count).toBe(0);
    // No support:view: the ticket count is not given.
    expect(res.body.tickets_past_first_response).toBeNull();
  });

  it('counts late tickets for support:view holders', async () => {
    const res = await adminGet(admin, '/dashboard/alerts');
    expect(typeof res.body.tickets_past_first_response).toBe('number');
  });
});

describe('GET /admin/dashboard/workload', () => {
  it('shows open requests per officer and open tasks per assignee', async () => {
    await prisma.service_requests.update({
      where: { id: requestsA[0] },
      data: { assigned_officer_id: officer.id },
    });
    await prisma.tasks.create({
      data: {
        service_request_id: requestsA[0],
        task_type: 'transcribe',
        status: 'queued',
        assignee_id: officer.id,
      },
    });
    const res = await adminGet(officer, '/dashboard/workload');
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    // Counted over the officer's projects (Prompt B8): their request, and two without officer.
    // The draft's two requests and its task are not counted (Prompt B11b).
    expect(res.body).toEqual({
      officers: [
        { officer: null, open_requests: 2 },
        { officer: { id: officer.id, full_name: expect.any(String) }, open_requests: 1 },
      ],
      assignees: [{ assignee: { id: officer.id, full_name: expect.any(String) }, open_tasks: 1 }],
    });
  });

  it('needs tasks:view', async () => {
    const noTasks = await staffWith(['requests:view']);
    expectError(await adminGet(noTasks, '/dashboard/workload'), 403, 'PERMISSION_DENIED');
    expect((await adminGet(noTasks, '/dashboard')).status).toBe(200);
  });
});
