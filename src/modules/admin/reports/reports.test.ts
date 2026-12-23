import { randomInt, randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { adminGet, staffWith } from '../../../../tests/helpers/admin.js';
import { expectError, uniqueEmail } from '../../../../tests/helpers/auth.js';
import { createService, languageId } from '../../../../tests/helpers/public.js';
import { createUserWithRoles, type SignedInUser } from '../../../../tests/helpers/staff.js';
import { app } from '../../../app.js';
import { todayIso } from '../../../common/dates.js';
import { prisma } from '../../../lib/prisma.js';

/*
 * Admin reports (Prompt B11). Hand-counted data, isolated from the rest of the shared test
 * database by:
 *   - a fresh service (requests, turnaround, queue, quality, revisions, delivery, linguist
 *     tasks), a fresh organisation (finance) and a fresh linguist, used as filters;
 *   - a random two-week window between 1971 and 2015 (Monday to Sunday, Malawi time) for the
 *     rows the customers and system-health reports count without a filter.
 * Day n of the window is `day(n)`; `at(n, '10:00')` is that day at 10:00 Malawi time (UTC+2).
 */

const api = request(app);
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

// A Monday: 1971-01-04 plus a random number of weeks (2300 weeks: until about 2015).
const WINDOW_START = new Date(Date.UTC(1971, 0, 4) + randomInt(0, 2300) * 7 * DAY_MS);
const day = (n: number) => new Date(WINDOW_START.getTime() + n * DAY_MS).toISOString().slice(0, 10);
const at = (n: number, time: string) => new Date(`${day(n)}T${time}+02:00`);
const FROM = day(0);
const TO = day(13);
const RANGE = `from=${FROM}&to=${TO}`;
const now = Date.now();
const today = todayIso();
const daysAgo = (n: number) => new Date(`${today}T00:00:00.000Z`).getTime() - n * DAY_MS;

let admin: SignedInUser;
let superAdmin: SignedInUser;
let serviceCode: string;
let orgId: string;
let orgName: string;
let linguistId: string;
const ids: Record<string, string> = {};

const get = (path: string, user: SignedInUser = admin) => adminGet(user, path);
type Body = {
  summary: { key: string; value: unknown; unit: string; currency?: string }[];
  series: { key: string; unit: string; points: { x: string; y: unknown }[] }[];
  columns: { key: string; label: string; type: string; currency?: string }[];
  rows: Record<string, unknown>[];
  pagination: { count: number; page: number; page_size: number };
};
const summaryOf = (body: Body) => Object.fromEntries(body.summary.map((s) => [s.key, s.value]));

async function seed() {
  const svc = await createService();
  serviceCode = svc.code;
  const [ny, en] = await Promise.all([languageId('ny'), languageId('en')]);
  orgName = `=SUM(A1) Ŵanthu ${randomUUID().slice(0, 6)}`;
  const org = await prisma.organisations.create({ data: { name: orgName }, select: { id: true } });
  orgId = org.id;

  const client = await prisma.users.create({
    data: {
      email: uniqueEmail(),
      full_name: 'Report client',
      user_type: 'client',
      created_at: at(0, '09:00'),
    },
  });
  const client2 = await prisma.users.create({
    data: {
      email: uniqueEmail(),
      full_name: 'Second client',
      user_type: 'client',
      created_at: at(3, '09:00'),
    },
  });
  const linguist = await prisma.users.create({
    data: { email: uniqueEmail(), full_name: 'Report linguist', user_type: 'linguist' },
  });
  linguistId = linguist.id;

  const project = await prisma.projects.create({
    data: {
      client_user_id: client.id,
      organisation_id: orgId,
      title: 'Report project',
      status: 'in_progress',
      submitted_at: at(0, '09:30'),
    },
  });
  await prisma.projects.createMany({
    data: [
      {
        client_user_id: client.id,
        title: 'Second',
        status: 'submitted',
        submitted_at: at(4, '10:00'),
      },
      {
        client_user_id: client2.id,
        title: 'Third',
        status: 'submitted',
        submitted_at: at(5, '10:00'),
      },
    ],
  });
  const p2 = await prisma.projects.findFirstOrThrow({
    where: { client_user_id: client.id, title: 'Second' },
  });

  const request = (data: {
    createdAt: Date;
    status: string;
    total: string;
    currency?: string;
    target?: string | null;
    source?: string;
    dueAt?: Date | null;
  }) =>
    prisma.service_requests.create({
      data: {
        project_id: project.id,
        service_id: svc.id,
        source_language_id: data.source ?? ny,
        target_language_id: data.target === undefined ? en : data.target,
        status: data.status,
        unit: 'audio_minute',
        line_total: data.total,
        currency: data.currency ?? 'MWK',
        due_at: data.dueAt ?? null,
        created_at: data.createdAt,
      },
    });
  const r1 = await request({
    createdAt: at(0, '10:00'),
    status: 'delivered',
    total: '1000',
    dueAt: at(2, '10:00'),
  });
  const r2 = await request({
    createdAt: at(0, '12:00'),
    status: 'completed',
    total: '50',
    currency: 'USD',
    source: en,
    target: ny,
    dueAt: at(1, '12:00'),
  });
  await request({ createdAt: at(1, '08:00'), status: 'cancelled', total: '500', target: null });
  const r4 = await request({
    createdAt: at(5, '09:00'),
    status: 'in_progress',
    total: '200',
    dueAt: new Date(now - HOUR_MS),
  });
  // Range edges in Malawi time: the first instant of day 0 and the last second of day 13 count.
  await request({ createdAt: at(0, '00:00:00'), status: 'submitted', total: '100' });
  await request({ createdAt: at(13, '23:59:59'), status: 'submitted', total: '0' });
  const r8 = await request({
    createdAt: at(6, '09:00'),
    status: 'queued',
    total: '0',
    dueAt: new Date(now + 12 * HOUR_MS),
  });
  // Just outside: a second before day 0, and day 14 at midnight.
  await request({
    createdAt: new Date(at(0, '00:00:00').getTime() - 1000),
    status: 'submitted',
    total: '7',
  });
  await request({ createdAt: at(14, '00:00:00'), status: 'submitted', total: '7' });
  ids.r2 = r2.id;
  ids.r4 = r4.id;
  ids.r8 = r8.id;

  // Tasks.
  const task = (data: {
    request: string;
    type: string;
    status: string;
    assignee?: string | null;
    approvedAt?: Date;
    startedAt?: Date;
    submittedAt?: Date;
    dueAt?: Date;
    payRate?: string | null;
    payAmount?: string | null;
    currency?: string;
    createdAt?: Date;
  }) =>
    prisma.tasks.create({
      data: {
        service_request_id: data.request,
        task_type: data.type,
        status: data.status,
        assignee_id: data.assignee ?? null,
        approved_at: data.approvedAt ?? null,
        started_at: data.startedAt ?? null,
        submitted_at: data.submittedAt ?? null,
        due_at: data.dueAt ?? null,
        pay_rate: data.payRate ?? null,
        pay_amount: data.payAmount ?? null,
        currency: data.currency ?? 'MWK',
        ...(data.createdAt && { created_at: data.createdAt }),
      },
    });
  const ta = await task({
    request: r1.id,
    type: 'translate',
    status: 'approved',
    assignee: linguist.id,
    startedAt: at(0, '12:00'),
    submittedAt: at(1, '06:00'),
    approvedAt: at(1, '08:00'),
    dueAt: at(1, '00:00'),
    payRate: '10',
    payAmount: '100',
  });
  const tb = await task({
    request: r2.id,
    type: 'transcribe',
    status: 'approved',
    assignee: linguist.id,
    startedAt: at(1, '10:00'),
    submittedAt: at(2, '04:00'),
    approvedAt: at(2, '10:00'),
    dueAt: at(3, '00:00'),
  });
  const tc = await task({
    request: r2.id,
    type: 'translate',
    status: 'approved',
    assignee: linguist.id,
    startedAt: at(2, '08:00'),
    submittedAt: at(3, '02:00'),
    approvedAt: at(3, '08:00'),
    payRate: '2',
    payAmount: '20',
    currency: 'USD',
  });
  await task({ request: r1.id, type: 'qa_review', status: 'approved', approvedAt: at(1, '09:00') });
  await task({ request: r1.id, type: 'deliver', status: 'approved', approvedAt: at(1, '09:30') });
  const te = await task({
    request: r4.id,
    type: 'translate',
    status: 'in_progress',
    assignee: linguist.id,
    createdAt: new Date(now - 5 * HOUR_MS),
  });
  await task({
    request: r4.id,
    type: 'proofread',
    status: 'queued',
    createdAt: new Date(now - 3 * HOUR_MS),
  });
  await task({
    request: r8.id,
    type: 'qa_review',
    status: 'queued',
    createdAt: new Date(now - HOUR_MS),
  });
  ids.tb = tb.id;
  ids.te = te.id;
  ids.teRef = te.reference;

  const payout = await prisma.linguist_payouts.create({
    data: {
      user_id: linguist.id,
      period_start: new Date(`${day(0)}T00:00:00Z`),
      period_end: new Date(`${day(13)}T00:00:00Z`),
      currency: 'MWK',
      total_amount: '100',
      status: 'paid',
    },
  });
  await prisma.payout_items.create({
    data: { payout_id: payout.id, task_id: ta.id, amount: '100' },
  });

  // Reviews: TA returned then approved in round 2; TB approved; TC returned then approved.
  const reviewer = await prisma.users.create({
    data: { email: uniqueEmail(), full_name: 'Reviewer', user_type: 'staff' },
  });
  const review = (
    taskId: string,
    decision: string,
    round: number,
    reviewedAt: Date,
    comments?: string,
  ) =>
    prisma.quality_reviews.create({
      data: {
        task_id: taskId,
        reviewer_id: reviewer.id,
        decision,
        round,
        reviewed_at: reviewedAt,
        comments,
      },
    });
  await review(
    ta.id,
    'returned',
    1,
    at(0, '23:00'),
    JSON.stringify({ format: 'review.v1', round: 1, reason: 'Wrong terminology', comments: [] }),
  );
  await review(ta.id, 'approved', 2, at(1, '08:00'));
  await review(tb.id, 'approved', 1, at(2, '10:00'));
  await review(tc.id, 'returned', 1, at(2, '09:00'), '  wrong TERMINOLOGY ');
  await review(tc.id, 'approved', 2, at(3, '08:00'));

  // Files: four delivered files, one infected, one failed, one pending, one still uploading.
  const file = (scan: string, upload = 'complete') =>
    prisma.files.create({
      data: {
        kind: 'deliverable',
        original_name: 'out.docx',
        storage_key: `tests/${randomUUID()}`,
        mime_type: 'application/octet-stream',
        size_bytes: 10,
        checksum_sha256: randomUUID().replace(/-/g, '').padEnd(64, '0'),
        upload_status: upload,
        scan_status: scan,
        created_at: at(1, '07:00'),
      },
    });
  const [f1, f2, f3, f4] = await Promise.all([
    file('clean'),
    file('clean'),
    file('clean'),
    file('clean'),
  ]);
  await Promise.all([
    file('infected'),
    file('failed'),
    file('pending'),
    file('pending', 'uploading'),
  ]);

  // Deliveries: R1 at day 1 (two files, client approved a day later), R1 again at day 4, R2 at day 3.
  const deliverable = (
    requestId: string,
    fileId: string,
    format: string,
    version: number,
    deliveredAt: Date,
    approvedAt?: Date,
  ) =>
    prisma.deliverables.create({
      data: {
        service_request_id: requestId,
        file_id: fileId,
        format,
        version,
        status: 'delivered',
        delivered_at: deliveredAt,
        client_approved_at: approvedAt ?? null,
      },
    });
  const d1a = await deliverable(r1.id, f1.id, 'docx', 1, at(1, '10:00'), at(2, '10:00'));
  await deliverable(r1.id, f2.id, 'srt', 1, at(1, '10:00'));
  await deliverable(r1.id, f3.id, 'docx', 2, at(4, '10:00'));
  const d2 = await deliverable(r2.id, f4.id, 'docx', 1, at(3, '12:00'));

  await prisma.revision_requests.createMany({
    data: [
      {
        deliverable_id: d1a.id,
        requested_by: client.id,
        reason_type: 'error',
        status: 'resolved',
        created_at: at(2, '10:00'),
        resolved_at: at(3, '10:00'),
      },
      {
        deliverable_id: d2.id,
        requested_by: client.id,
        reason_type: 'change',
        status: 'rejected',
        is_billable: true,
        created_at: at(4, '10:00'),
        resolved_at: at(4, '22:00'),
      },
      {
        deliverable_id: d1a.id,
        requested_by: client.id,
        status: 'open',
        created_at: at(5, '10:00'),
      },
    ],
  });

  // Invoices of the organisation (due dates relative to today for the ageing buckets).
  const dueIn = (days: number) => new Date(daysAgo(-days));
  const invoice = (data: {
    total: string;
    paid: string;
    currency: string;
    status: string;
    issuedAt: Date | null;
    dueAt: Date | null;
  }) =>
    prisma.invoices.create({
      data: {
        project_id: project.id,
        organisation_id: orgId,
        client_user_id: client.id,
        status: data.status,
        currency: data.currency,
        subtotal: data.total,
        total: data.total,
        amount_paid: data.paid,
        issued_at: data.issuedAt,
        due_at: data.dueAt,
      },
    });
  const i1 = await invoice({
    total: '1000',
    paid: '1000',
    currency: 'MWK',
    status: 'paid',
    issuedAt: at(0, '10:00'),
    dueAt: dueIn(14),
  });
  const i2 = await invoice({
    total: '50',
    paid: '20',
    currency: 'USD',
    status: 'partially_paid',
    issuedAt: at(1, '10:00'),
    dueAt: dueIn(-45),
  });
  const i3 = await invoice({
    total: '500',
    paid: '0',
    currency: 'MWK',
    status: 'issued',
    issuedAt: at(2, '10:00'),
    dueAt: dueIn(-10),
  });
  await invoice({
    total: '300',
    paid: '0',
    currency: 'MWK',
    status: 'draft',
    issuedAt: null,
    dueAt: null,
  });
  const i5 = await invoice({
    total: '700',
    paid: '0',
    currency: 'MWK',
    status: 'overdue',
    issuedAt: at(3, '10:00'),
    dueAt: dueIn(-90),
  });
  await invoice({
    total: '10',
    paid: '0',
    currency: 'USD',
    status: 'issued',
    issuedAt: at(-1, '10:00'),
    dueAt: dueIn(5),
  });
  ids.i3Ref = i3.reference;

  const payment = (data: {
    invoice: string;
    amount: string;
    currency: string;
    method: string;
    status: string;
    initiatedAt: Date;
    confirmedAt?: Date;
    provider?: string;
  }) =>
    prisma.payments.create({
      data: {
        invoice_id: data.invoice,
        client_user_id: client.id,
        method: data.method,
        provider: data.provider ?? null,
        idempotency_key: randomUUID(),
        amount: data.amount,
        currency: data.currency,
        status: data.status,
        initiated_at: data.initiatedAt,
        confirmed_at: data.confirmedAt ?? null,
      },
    });
  await payment({
    invoice: i1.id,
    amount: '1000',
    currency: 'MWK',
    method: 'airtel_money',
    status: 'confirmed',
    initiatedAt: at(0, '11:00'),
    confirmedAt: at(0, '11:05'),
    provider: 'simulator',
  });
  await payment({
    invoice: i2.id,
    amount: '20',
    currency: 'USD',
    method: 'card',
    status: 'confirmed',
    initiatedAt: at(1, '11:00'),
    confirmedAt: at(1, '11:05'),
    provider: 'cards',
  });
  await payment({
    invoice: i3.id,
    amount: '500',
    currency: 'MWK',
    method: 'airtel_money',
    status: 'failed',
    initiatedAt: at(2, '11:00'),
  });
  await payment({
    invoice: i3.id,
    amount: '500',
    currency: 'MWK',
    method: 'tnm_mpamba',
    status: 'expired',
    initiatedAt: at(2, '12:00'),
  });
  await payment({
    invoice: i3.id,
    amount: '500',
    currency: 'MWK',
    method: 'airtel_money',
    status: 'cancelled',
    initiatedAt: at(3, '11:00'),
  });
  await payment({
    invoice: i5.id,
    amount: '700',
    currency: 'MWK',
    method: 'bank_transfer',
    status: 'pending',
    initiatedAt: at(3, '12:00'),
  });

  // Enquiries and tickets.
  await prisma.enquiries.createMany({
    data: [
      { name: 'A', status: 'converted', converted_project_id: p2.id, created_at: at(1, '10:00') },
      { name: 'B', status: 'new', created_at: at(2, '10:00') },
      { name: 'C', status: 'spam', created_at: at(2, '11:00') },
    ],
  });
  await prisma.support_tickets.createMany({
    data: [
      {
        subject: 'A',
        description: 'x',
        status: 'resolved',
        created_at: at(1, '10:00'),
        first_responded_at: at(1, '12:00'),
        resolved_at: at(2, '10:00'),
      },
      {
        subject: 'B',
        description: 'x',
        status: 'open',
        created_at: at(3, '10:00'),
        first_responded_at: at(3, '16:00'),
      },
      {
        subject: 'C',
        description: 'x',
        status: 'resolved',
        created_at: at(-2, '10:00'),
        resolved_at: at(1, '09:00'),
      },
    ],
  });

  // Messages, webhooks and maintenance changes.
  const note = await prisma.notifications.create({
    data: { user_id: client.id, event_type: 'invoice_issued', title: 'Invoice' },
  });
  const delivery = (channel: string, status: string) => ({
    notification_id: note.id,
    channel,
    to_address: 'someone@example.test',
    status,
    created_at: at(2, '10:00'),
  });
  await prisma.notification_deliveries.createMany({
    data: [
      delivery('email', 'sent'),
      delivery('email', 'delivered'),
      delivery('email', 'failed'),
      delivery('sms', 'failed'),
      delivery('sms', 'queued'),
      delivery('in_app', 'failed'),
    ],
  });
  const hook = (provider: string, status: string) => ({
    provider,
    event_id: randomUUID(),
    payload: {},
    status,
    created_at: at(2, '10:00'),
  });
  await prisma.webhook_events.createMany({
    data: [hook('simulator', 'processed'), hook('simulator', 'failed'), hook('airtel', 'failed')],
  });
  await prisma.audit_logs.createMany({
    data: [
      {
        action: 'maintenance.enable',
        entity_type: 'setting',
        after_data: { enabled: true },
        occurred_at: at(2, '10:00'),
      },
      {
        action: 'maintenance.disable',
        entity_type: 'setting',
        after_data: { enabled: false },
        occurred_at: at(2, '11:00'),
      },
    ],
  });
}

beforeAll(async () => {
  [admin, superAdmin] = await Promise.all([
    createUserWithRoles(['admin']),
    createUserWithRoles(['super_admin']),
  ]);
  await seed();
}, 60_000);
afterAll(async () => {
  await prisma.$disconnect();
});

/* ------------------------------------------------------------------------- */

describe('permission reports:view', () => {
  it('admin and super admin open the catalogue and a report', async () => {
    for (const user of [admin, superAdmin]) {
      const res = await get('/reports', user);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
      const keys = (res.body.results as { key: string }[]).map((r) => r.key);
      expect(keys).toHaveLength(13);
      expect(keys).toContain('system-health');
      expect((await get('/reports/queue-by-stage', user)).status).toBe(200);
    }
  });

  it('officers, moderators, linguists and narrower scopes get 403', async () => {
    const [officer, moderator, linguist, own] = await Promise.all([
      createUserWithRoles(['officer']),
      createUserWithRoles(['moderator']),
      createUserWithRoles(['linguist'], 'linguist'),
      staffWith(['reports:view'], 'own'),
    ]);
    for (const user of [officer, moderator, linguist]) {
      expectError(await get('/reports', user), 403, 'PERMISSION_DENIED');
      expectError(await get(`/reports/revenue?${RANGE}`, user), 403, 'PERMISSION_DENIED');
      expectError(await get('/reports/revenue?format=csv', user), 403, 'PERMISSION_DENIED');
    }
    const res = await get('/reports/revenue', own);
    expectError(res, 403, 'PERMISSION_DENIED');
    expect(res.body.error.details).toMatchObject({ required_scope: 'all', scope: 'own' });
    expect((await api.get('/api/v1/admin/reports')).status).toBe(401);
  });
});

describe('parameters', () => {
  it('rejects unknown reports, parameters, filters and group_by values', async () => {
    const missing = await get('/reports/nope');
    expectError(missing, 404, 'NOT_FOUND');
    expect(missing.body.error.details.reason).toBe('REPORT_NOT_FOUND');
    expectError(await get('/reports/revenue?bogus=1'), 400, 'VALIDATION_ERROR');
    expectError(await get('/reports?from=2026-01-01'), 400, 'VALIDATION_ERROR');
    expectError(await get('/reports/revenue?from=2026-13-01'), 400, 'VALIDATION_ERROR');
    expectError(
      await get('/reports/revenue?from=2026-02-01&to=2026-01-01'),
      400,
      'VALIDATION_ERROR',
    );
    expectError(await get('/reports/revenue?page_size=101'), 400, 'VALIDATION_ERROR');
    const filter = await get(`/reports/revenue?linguist=${randomUUID()}`);
    expectError(filter, 400, 'REPORT_PARAMETER_NOT_SUPPORTED');
    expect(filter.body.error.details).toMatchObject({ parameter: 'linguist' });
    const group = await get('/reports/revenue?group_by=linguist');
    expectError(group, 400, 'REPORT_PARAMETER_NOT_SUPPORTED');
    expect(group.body.error.details).toMatchObject({ parameter: 'group_by', value: 'linguist' });
    expectError(await get('/reports/revenue?table=late'), 400, 'REPORT_PARAMETER_NOT_SUPPORTED');
    expectError(await get('/reports/requests-overview?status=nonsense'), 400, 'VALIDATION_ERROR');
    // customers: currency applies to the top_clients table only.
    expectError(
      await get('/reports/customers?currency=MWK'),
      400,
      'REPORT_PARAMETER_NOT_SUPPORTED',
    );
    expect((await get('/reports/customers?currency=MWK&table=top_clients')).status).toBe(200);
  });

  it('caps the range at 24 months and defaults to the last 30 days', async () => {
    expect((await get('/reports/queue-by-stage?from=2020-01-01&to=2021-12-31')).status).toBe(200);
    const long = await get('/reports/queue-by-stage?from=2020-01-01&to=2022-01-01');
    expectError(long, 400, 'REPORT_RANGE_TOO_LONG');
    expect(long.body.error.details).toMatchObject({ max_months: 24, latest_to: '2021-12-31' });
    const res = await get('/reports/queue-by-stage');
    expect(res.status).toBe(200);
    expect(res.body.to).toBe(today);
    expect(res.body.from).toBe(new Date(daysAgo(29)).toISOString().slice(0, 10));
    expect(res.body).toMatchObject({ time_zone: 'Africa/Blantyre', uses_range: false });
  });
});

describe('operations', () => {
  it('requests-overview counts the range in Malawi time and never mixes currencies', async () => {
    const res = await get(
      `/reports/requests-overview?${RANGE}&service=${serviceCode}&group_by=day&page_size=100`,
    );
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const body = res.body as Body;
    expect(summaryOf(body)).toEqual({
      requests: 7,
      open: 4,
      delivered: 2,
      cancelled: 1,
      value_mwk: '1800.00',
      value_usd: '50.00',
    });
    expect(body.summary.find((s) => s.key === 'value_usd')).toMatchObject({
      unit: 'USD',
      currency: 'USD',
    });
    // Every day of the range, zero-filled.
    expect(body.pagination.count).toBe(14);
    expect(body.rows[0]).toMatchObject({
      group: FROM,
      key: FROM,
      requests: 3,
      value_mwk: '1100.00',
      value_usd: '50.00',
    });
    expect(body.rows[13]).toMatchObject({ group: TO, requests: 1 });
    expect(body.rows[2]).toMatchObject({ requests: 0, value_mwk: '0.00' });
    expect(body.series[0].points).toHaveLength(14);

    const usd = await get(
      `/reports/requests-overview?${RANGE}&service=${serviceCode}&currency=USD`,
    );
    expect(summaryOf(usd.body as Body)).toEqual({
      requests: 1,
      open: 0,
      delivered: 1,
      cancelled: 0,
      value_usd: '50.00',
    });

    const byPair = await get(
      `/reports/requests-overview?${RANGE}&service=${serviceCode}&group_by=language_pair`,
    );
    const pairs = Object.fromEntries((byPair.body as Body).rows.map((r) => [r.key, r.requests]));
    expect(pairs).toEqual({ 'ny>en': 5, 'en>ny': 1, ny: 1 });

    const byStatus = await get(
      `/reports/requests-overview?${RANGE}&service=${serviceCode}&group_by=status&status=submitted`,
    );
    expect((byStatus.body as Body).rows).toEqual([
      expect.objectContaining({ key: 'submitted', group: 'Submitted', requests: 2 }),
    ]);
  });

  it('an empty range gives zeros, not errors', async () => {
    const res = await get(
      `/reports/requests-overview?from=1970-01-01&to=1970-01-31&service=${serviceCode}&group_by=week`,
    );
    expect(res.status).toBe(200);
    expect(summaryOf(res.body as Body)).toMatchObject({
      requests: 0,
      value_mwk: '0.00',
      value_usd: '0.00',
    });
    expect((res.body as Body).rows.every((r) => r.requests === 0)).toBe(true);
    const services = await get(
      `/reports/requests-overview?from=1970-01-01&to=1970-01-31&service=${serviceCode}&group_by=service`,
    );
    expect((services.body as Body).rows).toEqual([]);
    expect((services.body as Body).pagination.count).toBe(0);
  });

  it('turnaround: first delivery, on-time rate, late and at-risk requests', async () => {
    const res = await get(`/reports/turnaround?${RANGE}&service=${serviceCode}`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    // From the project's submission (day 0 09:30, Prompt B11b): R1 24.5 hours, R2 74.5 hours.
    expect(summaryOf(res.body as Body)).toEqual({
      delivered: 2,
      avg_hours: 49.5,
      median_hours: 49.5,
      on_time_rate: 50,
      late_delivered: 1,
      overdue_open: 1,
      at_risk: 1,
    });
    expect((res.body as Body).rows).toEqual([
      expect.objectContaining({
        key: serviceCode,
        delivered: 2,
        on_time: 1,
        late: 1,
        with_due_date: 2,
      }),
    ]);
    const late = await get(`/reports/turnaround?${RANGE}&service=${serviceCode}&table=late`);
    const rows = (late.body as Body).rows;
    expect(rows.map((r) => [r.id, r.state])).toEqual([
      [ids.r2, 'late_delivered'],
      [ids.r4, 'overdue'],
      [ids.r8, 'at_risk'],
    ]);
    expect(rows[0].hours_past_due).toBe(48);
    expect(rows[2].hours_past_due as number).toBeLessThan(0);
  });

  it('queue-by-stage: open tasks per stage now, unassigned and the oldest', async () => {
    const res = await get(`/reports/queue-by-stage?service=${serviceCode}`);
    expect(res.status).toBe(200);
    const body = res.body as Body;
    expect(body.rows.map((r) => [r.key, r.group, r.open_tasks, r.unassigned])).toEqual([
      ['intake', 'Intake', 0, 0],
      ['work', 'Work', 1, 0],
      ['proofread', 'Proofread', 1, 1],
      ['review', 'Review', 1, 1],
      ['delivery', 'Delivery', 0, 0],
    ]);
    expect(summaryOf(body)).toMatchObject({ open_tasks: 3, unassigned: 2 });
    expect(summaryOf(body).oldest_hours as number).toBeGreaterThanOrEqual(4.9);
    expect(body.rows[1].oldest_task).toBe(ids.teRef);
  });
});

describe('finance', () => {
  it('revenue: invoiced and paid in the range, outstanding and ageing now, per currency', async () => {
    const res = await get(`/reports/revenue?${RANGE}&organisation=${orgId}&group_by=organisation`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const body = res.body as Body;
    expect(summaryOf(body)).toEqual({
      invoiced_mwk: '2200.00',
      invoiced_usd: '50.00',
      paid_mwk: '1000.00',
      paid_usd: '20.00',
      outstanding_mwk: '1200.00',
      outstanding_usd: '40.00',
      overdue_mwk: '1200.00',
      overdue_usd: '30.00',
      overdue_0_30_mwk: '500.00',
      overdue_0_30_usd: '0.00',
      overdue_31_60_mwk: '0.00',
      overdue_31_60_usd: '30.00',
      overdue_61_plus_mwk: '700.00',
      overdue_61_plus_usd: '0.00',
    });
    for (const item of body.summary) expect(item.unit).toBe(item.currency);
    expect(body.rows).toEqual([
      expect.objectContaining({
        key: `organisation:${orgId}`,
        group: orgName,
        client_type: 'organisation',
        currency: 'MWK',
        invoiced: '2200.00',
        invoices: 3,
        paid: '1000.00',
        payments: 1,
        outstanding: '1200.00',
        overdue: '1200.00',
      }),
      expect.objectContaining({
        currency: 'USD',
        invoiced: '50.00',
        invoices: 1,
        paid: '20.00',
        outstanding: '30.00',
        overdue: '30.00',
      }),
    ]);
    const mwkOnly = await get(
      `/reports/revenue?${RANGE}&organisation=${orgId}&currency=MWK&group_by=week`,
    );
    const mwk = mwkOnly.body as Body;
    expect(mwk.summary.every((s) => s.currency === 'MWK')).toBe(true);
    expect(mwk.rows.every((r) => r.currency === 'MWK')).toBe(true);
    expect(mwk.rows.map((r) => r.invoiced)).toEqual(['2200.00', '0.00']);
    expect(mwk.series.map((s) => s.key)).toEqual(['invoiced_mwk', 'paid_mwk']);
  });

  it('payments: outcomes and success rate by method, per currency', async () => {
    const res = await get(`/reports/payments?${RANGE}&organisation=${orgId}`);
    expect(res.status).toBe(200);
    const body = res.body as Body;
    expect(summaryOf(body)).toEqual({
      attempts: 6,
      paid: 2,
      failed: 1,
      cancelled: 1,
      expired: 1,
      pending: 1,
      success_rate: 40,
      amount_paid_mwk: '1000.00',
      amount_paid_usd: '20.00',
    });
    const airtel = body.rows.find((r) => r.key === 'airtel_money');
    expect(airtel).toMatchObject({
      group: 'Airtel money',
      currency: 'MWK',
      attempts: 3,
      paid: 1,
      failed: 1,
      cancelled: 1,
      success_rate: 33.3,
      amount_paid: '1000.00',
    });
    const failed = await get(`/reports/payments?${RANGE}&organisation=${orgId}&status=failed`);
    expect(summaryOf(failed.body as Body)).toMatchObject({ attempts: 1, failed: 1 });
  });

  it('client-balances: outstanding per organisation and its oldest unpaid invoice', async () => {
    const res = await get(`/reports/client-balances?organisation=${orgId}`);
    expect(res.status).toBe(200);
    const body = res.body as Body;
    expect(body.rows).toEqual([
      expect.objectContaining({
        group: orgName,
        client_type: 'organisation',
        currency: 'MWK',
        outstanding: '1200.00',
        overdue: '1200.00',
        unpaid_invoices: 2,
        oldest_invoice: ids.i3Ref,
        days_overdue: 90,
      }),
      expect.objectContaining({
        currency: 'USD',
        outstanding: '40.00',
        overdue: '30.00',
        unpaid_invoices: 2,
      }),
    ]);
    expect(summaryOf(body)).toMatchObject({
      outstanding_mwk: '1200.00',
      outstanding_usd: '40.00',
      clients_mwk: 1,
      clients_usd: 1,
      unpaid_invoices: 4,
    });
  });
});

describe('linguists', () => {
  it('linguist-pay: completed, earned, paid, owed per currency and NO_PAY_RATE tasks', async () => {
    const res = await get(`/reports/linguist-pay?${RANGE}&linguist=${linguistId}`);
    expect(res.status).toBe(200);
    const body = res.body as Body;
    expect(summaryOf(body)).toEqual({
      tasks_completed: 3,
      no_pay_rate: 1,
      earned_mwk: '100.00',
      earned_usd: '20.00',
      paid_mwk: '100.00',
      paid_usd: '0.00',
      owed_mwk: '0.00',
      owed_usd: '20.00',
    });
    expect(body.rows).toEqual([
      expect.objectContaining({
        key: linguistId,
        group: 'Report linguist',
        currency: 'MWK',
        tasks_completed: 2,
        earned: '100.00',
        paid: '100.00',
        owed: '0.00',
        no_pay_rate: 1,
      }),
      expect.objectContaining({
        currency: 'USD',
        tasks_completed: 1,
        earned: '20.00',
        owed: '20.00',
        no_pay_rate: 0,
      }),
    ]);
    const missing = await get(
      `/reports/linguist-pay?${RANGE}&linguist=${linguistId}&table=no_pay_rate`,
    );
    expect((missing.body as Body).rows).toEqual([
      expect.objectContaining({
        task_id: ids.tb,
        task_type: 'transcribe',
        linguist: 'Report linguist',
        fix: `PATCH /admin/tasks/${ids.tb}`,
      }),
    ]);
  });

  it('linguist-workload: open now, average hours, return and late rates', async () => {
    const res = await get(`/reports/linguist-workload?${RANGE}&linguist=${linguistId}`);
    expect(res.status).toBe(200);
    expect((res.body as Body).rows).toEqual([
      expect.objectContaining({
        key: linguistId,
        open_tasks: 1,
        completed: 3,
        avg_hours: 18,
        reviews: 5,
        returned: 2,
        return_rate: 40,
        with_due_date: 2,
        late: 1,
        late_rate: 50,
      }),
    ]);
  });
});

describe('quality', () => {
  it('quality-reviews: decisions, rounds before approval and top return reasons', async () => {
    const res = await get(
      `/reports/quality-reviews?${RANGE}&service=${serviceCode}&group_by=task_type`,
    );
    expect(res.status).toBe(200);
    const body = res.body as Body;
    expect(summaryOf(body)).toEqual({
      reviews: 5,
      approved: 3,
      returned: 2,
      return_rate: 40,
      avg_rounds_to_approval: 1.67,
    });
    expect(body.rows.map((r) => [r.key, r.group, r.reviews, r.returned])).toEqual([
      ['translate', 'Translation', 4, 2],
      ['transcribe', 'Transcription', 1, 0],
    ]);
    const reasons = await get(
      `/reports/quality-reviews?${RANGE}&service=${serviceCode}&table=return_reasons`,
    );
    expect((reasons.body as Body).rows).toEqual([
      expect.objectContaining({
        key: 'wrong terminology',
        reason: 'Wrong terminology',
        returned: 2,
        share: 100,
      }),
    ]);
  });

  it('revisions: accepted, declined and resolution time', async () => {
    const res = await get(
      `/reports/revisions?${RANGE}&service=${serviceCode}&group_by=reason_type`,
    );
    expect(res.status).toBe(200);
    const body = res.body as Body;
    expect(summaryOf(body)).toEqual({
      requested: 3,
      accepted: 1,
      declined: 1,
      open: 1,
      avg_resolution_hours: 18,
    });
    expect(body.rows.find((r) => r.key === 'change')).toMatchObject({
      group: 'Change',
      declined: 1,
      billable: 1,
    });
  });
});

describe('customers, delivery and system health', () => {
  it('customers: new, active and repeat clients, enquiries and tickets', async () => {
    const res = await get(`/reports/customers?${RANGE}&group_by=week`);
    expect(res.status).toBe(200);
    const body = res.body as Body;
    expect(summaryOf(body)).toEqual({
      new_clients: 2,
      active_clients: 2,
      repeat_clients: 1,
      enquiries_received: 2,
      enquiries_converted: 1,
      conversion_rate: 50,
      tickets_opened: 2,
      tickets_closed: 2,
      median_first_response_hours: 4,
    });
    expect(body.rows.map((r) => [r.group, r.new_clients])).toEqual([
      [FROM, 2],
      [day(7), 0],
    ]);
    const top = await get(`/reports/customers?${RANGE}&table=top_clients&currency=MWK`);
    expect((top.body as Body).rows).toEqual([
      expect.objectContaining({
        key: `organisation:${orgId}`,
        group: orgName,
        currency: 'MWK',
        revenue: '1000.00',
        payments: 1,
      }),
    ]);
  });

  it('delivery: approval to delivery, client approval, revisions and files', async () => {
    const res = await get(`/reports/delivery?${RANGE}&service=${serviceCode}`);
    expect(res.status).toBe(200);
    expect(summaryOf(res.body as Body)).toEqual({
      deliveries: 3,
      files: 4,
      files_per_delivery: 1.33,
      avg_hours_approval_to_delivery: 26,
      avg_hours_delivery_to_client_approval: 24,
      needed_revision: 2,
      revision_rate: 66.7,
    });
  });

  it('system-health: messages, webhooks, scans, jobs and maintenance', async () => {
    const res = await get(`/reports/system-health?${RANGE}`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const s = summaryOf(res.body as Body);
    expect(s).toMatchObject({
      emails_sent: 2,
      emails_failed: 1,
      sms_sent: 0,
      sms_failed: 1,
      webhook_failures: 2,
      files_pending: 1,
      files_infected: 1,
      files_scan_failed: 1,
      maintenance_changes: 2,
    });
    expect(s.job_failures === null || typeof s.job_failures === 'number').toBe(true);
    // Oldest pending scan is measured now over every pending file: at least this one's age.
    const age = (now - at(1, '07:00').getTime()) / HOUR_MS;
    expect(s.oldest_pending_hours as number).toBeGreaterThanOrEqual(Math.floor(age) - 1);
    expect((res.body as Body).rows).toEqual([
      expect.objectContaining({
        event: 'invoice_issued',
        channel: 'email',
        sent: 2,
        failed: 1,
        queued: 0,
        failure_rate: 33.3,
      }),
      expect.objectContaining({
        event: 'invoice_issued',
        channel: 'sms',
        sent: 0,
        failed: 1,
        queued: 1,
        failure_rate: 100,
      }),
    ]);
    const files = await get(`/reports/system-health?${RANGE}&table=files`);
    expect((files.body as Body).rows.map((r) => [r.scan_status, r.files])).toEqual([
      ['pending', 1],
      ['clean', 4],
      ['infected', 1],
      ['failed', 1],
    ]);
    const maint = await get(`/reports/system-health?${RANGE}&table=maintenance`);
    expect((maint.body as Body).rows.map((r) => [r.action, r.enabled_after])).toEqual([
      ['maintenance.disable', false],
      ['maintenance.enable', true],
    ]);
  });
});

/*
 * Prompt B11b: draft projects count nowhere, and turnaround starts at the project's submission.
 * Its own service, and a week in 2017 (after the random window, so the unfiltered customers
 * and system-health counts above are untouched; the files are not complete uploads).
 */
describe('draft projects and submission time', () => {
  const B11B_RANGE = 'from=2017-03-06&to=2017-03-12';
  const mw = (iso: string) => new Date(`${iso}+02:00`);
  let code: string;
  const b11b: Record<string, string> = {};

  beforeAll(async () => {
    const svc = await createService();
    code = svc.code;
    const client = await prisma.users.create({
      data: { email: uniqueEmail(), full_name: 'Draft report client', user_type: 'client' },
    });
    const project = (status: string, submittedAt: Date | null) =>
      prisma.projects.create({
        data: {
          client_user_id: client.id,
          title: `B11b ${status}`,
          status,
          submitted_at: submittedAt,
        },
      });
    const submitted = await project('in_progress', mw('2017-03-06T08:00:00'));
    const noSubmission = await project('in_progress', null);
    const draft = await project('draft', null);
    const req = (projectId: string, status: string, createdAt: Date, dueAt: Date | null) =>
      prisma.service_requests.create({
        data: {
          project_id: projectId,
          service_id: svc.id,
          status,
          unit: 'audio_minute',
          line_total: '100',
          created_at: createdAt,
          due_at: dueAt,
        },
      });
    const deliver = async (requestId: string, deliveredAt: Date) => {
      const file = await prisma.files.create({
        data: {
          kind: 'deliverable',
          original_name: 'b11b.docx',
          storage_key: `tests/${randomUUID()}`,
          mime_type: 'application/octet-stream',
          size_bytes: 10,
          checksum_sha256: randomUUID().replace(/-/g, '').padEnd(64, '0'),
          upload_status: 'uploading',
          created_at: deliveredAt,
        },
      });
      await prisma.deliverables.create({
        data: {
          service_request_id: requestId,
          file_id: file.id,
          format: 'docx',
          version: 1,
          status: 'delivered',
          delivered_at: deliveredAt,
        },
      });
    };
    // Submitted 08:00, created 20:00, first delivery two days later at 08:00: 48 hours (not 36).
    const a = await req(
      submitted.id,
      'delivered',
      mw('2017-03-06T20:00:00'),
      mw('2017-03-09T00:00:00'),
    );
    await deliver(a.id, mw('2017-03-08T08:00:00'));
    // An open request of a submitted project, past due now: counted.
    const late = await req(
      submitted.id,
      'in_progress',
      mw('2017-03-06T21:00:00'),
      new Date(now - HOUR_MS),
    );
    // No submission time: from the request's creation, 24 hours.
    const b = await req(noSubmission.id, 'delivered', mw('2017-03-07T08:00:00'), null);
    await deliver(b.id, mw('2017-03-08T08:00:00'));
    // The draft: overdue, at risk, delivered and an open task. None of it counts.
    const d1 = await req(draft.id, 'submitted', mw('2017-03-06T09:00:00'), new Date(now - HOUR_MS));
    await req(draft.id, 'submitted', mw('2017-03-06T09:30:00'), new Date(now + 2 * HOUR_MS));
    await deliver(d1.id, mw('2017-03-07T09:00:00'));
    await prisma.tasks.create({
      data: {
        service_request_id: d1.id,
        task_type: 'transcribe',
        status: 'queued',
        assignee_id: linguistId,
      },
    });
    b11b.late = late.id;
  });

  it('turnaround starts at submission; a draft request is not overdue, at risk or delivered', async () => {
    const res = await get(`/reports/turnaround?${B11B_RANGE}&service=${code}`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(summaryOf(res.body as Body)).toMatchObject({
      delivered: 2,
      avg_hours: 36,
      median_hours: 36,
      on_time_rate: 100,
      overdue_open: 1,
      at_risk: 0,
    });
    const late = await get(`/reports/turnaround?${B11B_RANGE}&service=${code}&table=late`);
    expect((late.body as Body).rows.map((r) => [r.id, r.state])).toEqual([[b11b.late, 'overdue']]);
  });

  it('requests, queue and workload leave the draft out', async () => {
    const overview = await get(`/reports/requests-overview?${B11B_RANGE}&service=${code}`);
    expect(summaryOf(overview.body as Body)).toMatchObject({ requests: 3, value_mwk: '300.00' });
    const queue = await get(`/reports/queue-by-stage?service=${code}`);
    expect((queue.body as Body).rows.every((r) => r.open_tasks === 0)).toBe(true);
    const workload = await get(`/reports/linguist-workload?${B11B_RANGE}&service=${code}`);
    expect((workload.body as Body).rows).toEqual([]);
  });
});

describe('CSV export', () => {
  it('streams UTF-8 with a BOM, the screen labels, Malawi times and formula guards; audited', async () => {
    const json = await get(`/reports/client-balances?organisation=${orgId}`);
    const res = await get(`/reports/client-balances?organisation=${orgId}&format=csv&${RANGE}`);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('text/csv; charset=utf-8');
    expect(res.headers['content-disposition']).toBe(
      `attachment; filename="report-client-balances-${FROM}-${TO}.csv"`,
    );
    expect(res.headers['x-report-rows']).toBe('2');
    const text = res.text;
    expect(text.startsWith('\uFEFF')).toBe(true);
    const lines = text.slice(1).split('\r\n');
    const labels = (json.body as Body).columns.map((c) => c.label);
    expect(lines[0]).toBe(labels.join(','));
    expect(lines).toHaveLength(4); // header, MWK, USD, and the empty string after the last CRLF
    // The organisation name starts with "=": written as text. Chichewa letters are kept.
    expect(
      lines[1].startsWith(`'${orgName},organisation,MWK,1200.00,1200.00,2,${ids.i3Ref},`),
    ).toBe(true);
    expect(lines[1]).toContain('Ŵanthu');
    expect(lines[1]).toMatch(/,\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\+02:00,/);

    const audit = await prisma.audit_logs.findFirst({
      where: { action: 'report.export', actor_id: admin.id },
      orderBy: { id: 'desc' },
    });
    expect(audit?.after_data).toMatchObject({
      report: 'client-balances',
      from: FROM,
      to: TO,
      filters: { organisation: orgId },
      rows: 2,
    });
  });

  it('exports another table by name, and an empty range as just the header', async () => {
    const res = await get(
      `/reports/linguist-pay?${RANGE}&linguist=${linguistId}&table=no_pay_rate&format=csv`,
    );
    expect(res.status).toBe(200);
    expect(res.headers['content-disposition']).toContain(
      `report-linguist-pay-no_pay_rate-${FROM}-${TO}.csv`,
    );
    const empty = await get(
      `/reports/turnaround?from=1970-01-01&to=1970-01-07&service=${serviceCode}&format=csv`,
    );
    expect(empty.status).toBe(200);
    expect(empty.text.split('\r\n').filter(Boolean)).toHaveLength(1);
  });
});
