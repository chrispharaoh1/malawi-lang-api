import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedNotificationTemplates } from '../../../../prisma/notification-templates.js';
import {
  adminDelete,
  adminGet,
  idsOf,
  adminPatch,
  adminPost,
  staffWith,
  statusOf,
  submittedProject,
  todaysTaxRate,
} from '../../../../tests/helpers/admin.js';
import { expectError } from '../../../../tests/helpers/auth.js';
import { acceptQuoteApi } from '../../../../tests/helpers/billing.js';
import { newClient, pricedService, type Client } from '../../../../tests/helpers/projects.js';
import { auditCount, type SignedInUser } from '../../../../tests/helpers/staff.js';
import { app } from '../../../app.js';
import { businessToday, formatDate } from '../../../common/dates.js';
import { Decimal } from '../../../common/money.js';
import { prisma } from '../../../lib/prisma.js';
import { notificationsSettled } from '../../../services/notification.service.js';
import { settingsService } from '../../../services/settings.service.js';

const api = request(app);
const QUOTES = ['quotes:view', 'quotes:create', 'quotes:send'];

let officer: SignedInUser;
let approver: SignedInUser;
let viewer: SignedInUser;
let client: Client;
let serviceCode: string;
let rate: string;

beforeAll(async () => {
  await seedNotificationTemplates(prisma);
  [officer, approver, viewer, client] = await Promise.all([
    staffWith(QUOTES),
    staffWith([...QUOTES, 'quotes:approve']),
    staffWith(['quotes:view']),
    newClient(),
  ]);
  serviceCode = (await pricedService()).code;
  rate = await todaysTaxRate();
});
afterAll(async () => {
  await prisma.settings.deleteMany({ where: { setting_key: 'quotes.approval_threshold' } });
  settingsService.clearCache();
  await notificationsSettled();
  await prisma.$disconnect();
});

/** subtotal - discount + tax at today's rate, as the server computes it. */
function expectedTotals(subtotal: string, discount = '0') {
  const taxable = new Decimal(subtotal).minus(discount);
  const tax = taxable.times(rate).dividedBy(100).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  return { tax_total: tax.toFixed(2), total: taxable.plus(tax).toFixed(2) };
}

async function draftFor(requests = 2) {
  const project = await submittedProject(client, serviceCode, { requests });
  const res = await adminPost(officer, `/projects/${project.projectId}/quotes`);
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return {
    ...project,
    quote: res.body as { id: string; reference: string; items: { id: string }[] },
  };
}

describe('creating a quote', () => {
  it('makes a draft from the requests and moves a submitted project to under_review', async () => {
    const { projectId, requestIds } = await submittedProject(client, serviceCode, { requests: 2 });
    const res = await adminPost(officer, `/projects/${projectId}/quotes`, { notes: 'Thanks!' });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const validUntil = formatDate(new Date(businessToday().getTime() + 14 * 86_400_000));
    expect(res.body).toMatchObject({
      status: 'draft',
      version: 1,
      currency: 'MWK',
      subtotal: '2000.00',
      discount_total: '0.00',
      tax_rate_percent: rate,
      ...expectedTotals('2000'),
      valid_until: validUntil,
      notes: 'Thanks!',
      prepared_by: { id: officer.id },
      project: { id: projectId, status: 'under_review' },
    });
    expect(res.body.items).toHaveLength(2);
    expect(res.body.items[0]).toMatchObject({
      service_request_id: requestIds[0],
      quantity: '10',
      unit: 'audio_minute',
      unit_price: '100.00',
      line_total: '1000.00',
    });
    expect(res.body.items[0].description).toContain('.mp3');
    expect(Array.isArray(res.body.items[0].modifiers)).toBe(true);
    if (rate === '0.00') expect(res.body.warnings[0].code).toBe('NO_TAX_RATE');
    for (const id of requestIds) expect(await statusOf('request', id)).toBe('under_review');
    expect(await auditCount(res.body.id as string, 'quote.create')).toBe(1);

    // One draft at a time.
    expectError(
      await adminPost(officer, `/projects/${projectId}/quotes`),
      409,
      'QUOTE_DRAFT_EXISTS',
    );
    // Drafts are invisible to the client.
    const mine = await api.get(`/api/v1/projects/${projectId}/quotes`).set(client.auth);
    expect(mine.body.results).toEqual([]);
  });

  it('marks staff-priced requests as manual overrides', async () => {
    const { projectId, requestId } = await submittedProject(client, serviceCode);
    await prisma.service_requests.update({
      where: { id: requestId },
      data: { unit_price: 80, line_total: 800, estimated_by_system: false },
    });
    const res = await adminPost(officer, `/projects/${projectId}/quotes`);
    expect(res.body.items[0]).toMatchObject({
      line_total: '800.00',
      modifiers: [{ type: 'manual_override' }],
    });
  });

  it('only for submitted or under_review projects, in scope', async () => {
    const { projectId } = await submittedProject(client, serviceCode);
    await prisma.projects.update({ where: { id: projectId }, data: { status: 'queued' } });
    expectError(
      await adminPost(officer, `/projects/${projectId}/quotes`),
      409,
      'PROJECT_NOT_QUOTABLE',
    );
    expectError(await adminPost(officer, `/projects/${randomUUID()}/quotes`), 404, 'NOT_FOUND');
    expectError(await adminPost(viewer, `/projects/${projectId}/quotes`), 403, 'PERMISSION_DENIED');
    expectError(
      await adminPost(officer, `/projects/${projectId}/quotes`, { total: 5 }),
      400,
      'VALIDATION_ERROR',
    );
    const own = await staffWith(QUOTES, 'own');
    const other = await submittedProject(client, serviceCode);
    expectError(await adminPost(own, `/projects/${other.projectId}/quotes`), 404, 'NOT_FOUND');
  });
});

describe('editing a draft', () => {
  it('changes, removes, adds and reorders items and recomputes the totals', async () => {
    const { quote } = await draftFor(2);
    const [first, second] = quote.items as [{ id: string }, { id: string }];
    const res = await adminPatch(officer, `/quotes/${quote.id}`, {
      items: [
        { description: 'Rush delivery', quantity: 1, unit: 'item', unit_price: '250' },
        { id: first.id, quantity: '12.5' },
      ],
      discount_total: '50',
      notes: null,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.items).toEqual([
      expect.objectContaining({
        description: 'Rush delivery',
        service_request_id: null,
        line_total: '250.00',
        modifiers: [],
      }),
      expect.objectContaining({
        id: first.id,
        quantity: '12.5',
        line_total: '1250.00',
        modifiers: [{ type: 'manual_override' }],
      }),
    ]);
    expect(res.body).toMatchObject({
      subtotal: '1500.00',
      discount_total: '50.00',
      ...expectedTotals('1500', '50'),
      notes: null,
    });
    expect(await prisma.quote_items.count({ where: { id: second.id } })).toBe(0);
    const audit = await prisma.audit_logs.findFirstOrThrow({
      where: { entity_id: quote.id, action: 'quote.update' },
    });
    expect(audit.before_data).toMatchObject({ subtotal: '2000.00' });
    expect(audit.after_data).toMatchObject({ subtotal: '1500.00' });
  });

  it('validates the edit', async () => {
    const { quote } = await draftFor(1);
    for (const body of [
      {},
      { items: [{ description: 'Missing price', quantity: 1, unit: 'item' }] },
      { items: [{ id: randomUUID() }] },
      {
        items: [
          {
            description: 'x',
            quantity: 1,
            unit: 'item',
            unit_price: 1,
            service_request_id: randomUUID(),
          },
        ],
      },
      { discount_total: '99999' },
      { valid_until: '2020-01-01' },
      { total: '1' },
    ]) {
      expectError(await adminPatch(officer, `/quotes/${quote.id}`, body), 400, 'VALIDATION_ERROR');
    }
    expectError(
      await adminPatch(viewer, `/quotes/${quote.id}`, { notes: 'x' }),
      403,
      'PERMISSION_DENIED',
    );
  });
});

describe('sending', () => {
  it('sends: quote, project and requests move on, history and client notified', async () => {
    const { projectId, requestIds, quote } = await draftFor(2);
    const res = await adminPost(officer, `/quotes/${quote.id}/send`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ status: 'sent', prepared_by: { id: officer.id } });
    expect(res.body.sent_at).not.toBeNull();
    expect(await statusOf('project', projectId)).toBe('quote_sent');
    for (const id of requestIds) expect(await statusOf('request', id)).toBe('quote_sent');
    const history = await prisma.status_history.findMany({
      where: {
        entity_id: { in: [quote.id, projectId] },
        to_status: { in: ['sent', 'quote_sent'] },
      },
    });
    expect(history.map((h) => h.entity_type).sort()).toEqual(['project', 'quote']);
    expect(await auditCount(quote.id, 'quote.send')).toBe(1);
    await notificationsSettled();
    expect(
      await prisma.notifications.count({
        where: { user_id: client.id, event_type: 'quote_sent', entity_id: quote.id },
      }),
    ).toBe(1);
    expectError(await adminPost(officer, `/quotes/${quote.id}/send`), 409, 'QUOTE_NOT_DRAFT');
    expectError(
      await adminPatch(officer, `/quotes/${quote.id}`, { notes: 'x' }),
      409,
      'QUOTE_NOT_DRAFT',
    );
  });

  it('refuses an empty quote, a zero total and a past validity', async () => {
    const { quote } = await draftFor(1);
    await adminPatch(officer, `/quotes/${quote.id}`, { items: [] });
    expectError(await adminPost(officer, `/quotes/${quote.id}/send`), 422, 'QUOTE_EMPTY');
    await adminPatch(officer, `/quotes/${quote.id}`, {
      items: [{ description: 'Free sample', quantity: 1, unit: 'item', unit_price: 0 }],
    });
    expectError(await adminPost(officer, `/quotes/${quote.id}/send`), 422, 'QUOTE_TOTAL_ZERO');
    await adminPatch(officer, `/quotes/${quote.id}`, {
      items: [{ description: 'Work', quantity: 1, unit: 'item', unit_price: 10 }],
    });
    await prisma.quotes.update({
      where: { id: quote.id },
      data: { valid_until: new Date('2020-01-01') },
    });
    expectError(await adminPost(officer, `/quotes/${quote.id}/send`), 422, 'QUOTE_VALIDITY_PAST');
    expectError(
      await adminPost(officer, `/quotes/${quote.id}/send`, { now: true }),
      400,
      'VALIDATION_ERROR',
    );
    expectError(await adminPost(viewer, `/quotes/${quote.id}/send`), 403, 'PERMISSION_DENIED');
  });

  it('needs quotes:approve at or above the approval threshold', async () => {
    const { quote } = await draftFor(2); // total 2000 + tax
    await prisma.settings.upsert({
      where: { setting_key: 'quotes.approval_threshold' },
      create: { setting_key: 'quotes.approval_threshold', value: 2000, category: 'quotes' },
      update: { value: 2000 },
    });
    settingsService.clearCache();
    try {
      const denied = expectError(
        await adminPost(officer, `/quotes/${quote.id}/send`),
        403,
        'APPROVAL_REQUIRED',
      );
      expect(denied.details).toMatchObject({ threshold: '2000', currency: 'MWK' });
      expect((await adminPost(approver, `/quotes/${quote.id}/send`)).status).toBe(200);
    } finally {
      await prisma.settings.deleteMany({ where: { setting_key: 'quotes.approval_threshold' } });
      settingsService.clearCache();
    }
  });
});

describe('revising and deleting', () => {
  it('revises a sent quote; sending the new version supersedes the old one', async () => {
    const { projectId, quote } = await draftFor(1);
    await adminPost(officer, `/quotes/${quote.id}/send`);
    expectError(await adminPost(officer, `/quotes/${randomUUID()}/revise`), 404, 'NOT_FOUND');

    const revised = await adminPost(officer, `/quotes/${quote.id}/revise`);
    expect(revised.status, JSON.stringify(revised.body)).toBe(201);
    expect(revised.body).toMatchObject({ status: 'draft', version: 2, subtotal: '1000.00' });
    expect(revised.body.items).toHaveLength(1);
    // The old quote stays sent until the new one goes out.
    expect((await adminGet(viewer, `/quotes/${quote.id}`)).body.status).toBe('sent');
    expectError(await adminPost(officer, `/quotes/${quote.id}/revise`), 409, 'QUOTE_DRAFT_EXISTS');

    const sent = await adminPost(officer, `/quotes/${revised.body.id}/send`);
    expect(sent.status, JSON.stringify(sent.body)).toBe(200);
    expect((await adminGet(viewer, `/quotes/${quote.id}`)).body.status).toBe('superseded');
    expect(await statusOf('project', projectId)).toBe('quote_sent');
    expectError(
      await adminPost(officer, `/quotes/${revised.body.id}/revise`, { x: 1 }),
      400,
      'VALIDATION_ERROR',
    );
  });

  it('refuses to revise a draft or an accepted quote', async () => {
    const { quote } = await draftFor(1);
    expectError(await adminPost(officer, `/quotes/${quote.id}/revise`), 409, 'QUOTE_NOT_REVISABLE');
  });

  it('deletes drafts only', async () => {
    const { quote } = await draftFor(1);
    expect((await adminDelete(officer, `/quotes/${quote.id}`)).status).toBe(204);
    expectError(await adminGet(viewer, `/quotes/${quote.id}`), 404, 'NOT_FOUND');
    expect(await auditCount(quote.id, 'quote.delete')).toBe(1);

    const other = await draftFor(1);
    await adminPost(officer, `/quotes/${other.quote.id}/send`);
    expectError(await adminDelete(officer, `/quotes/${other.quote.id}`), 409, 'QUOTE_NOT_DRAFT');
    expectError(await adminDelete(viewer, `/quotes/${other.quote.id}`), 403, 'PERMISSION_DENIED');
  });
});

describe('listing', () => {
  it('filters by project, status and search', async () => {
    const { projectId, quote } = await draftFor(1);
    const list = await adminGet(viewer, `/quotes?project=${projectId}`);
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    expect(idsOf(list.body.results)).toEqual([quote.id]);
    expect((await adminGet(viewer, `/quotes?project=${projectId}&status=sent`)).body.count).toBe(0);
    expect((await adminGet(viewer, `/quotes?q=${quote.reference}`)).body.count).toBe(1);
    expect(
      (await adminGet(viewer, `/quotes?client=${client.id}&currency=MWK`)).body.count,
    ).toBeGreaterThan(0);
    expectError(await adminGet(viewer, '/quotes?status=open'), 400, 'VALIDATION_ERROR');
  });
});

describe('end to end', () => {
  it('staff send a quote and the client accepts it through the client endpoint', async () => {
    const { projectId, requestIds, quote } = await draftFor(2);
    expect((await adminPost(officer, `/quotes/${quote.id}/send`)).status).toBe(200);

    const mine = await api.get(`/api/v1/projects/${projectId}/quotes`).set(client.auth);
    expect(idsOf(mine.body.results)).toEqual([quote.id]);
    const accepted = await acceptQuoteApi(client, quote.id);
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
    expect(await statusOf('project', projectId)).toBe('awaiting_payment');
    for (const id of requestIds) expect(await statusOf('request', id)).toBe('awaiting_payment');
    const invoice = await prisma.invoices.findFirstOrThrow({ where: { quote_id: quote.id } });
    expect(invoice.total.toFixed(2)).toBe(expectedTotals('2000').total);
    expect((await adminGet(viewer, `/quotes/${quote.id}`)).body.status).toBe('accepted');
    expectError(await adminPost(officer, `/quotes/${quote.id}/revise`), 409, 'QUOTE_NOT_REVISABLE');
  });
});
