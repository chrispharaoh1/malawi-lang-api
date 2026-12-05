import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { adminGet, adminPost, staffWith } from '../../../../tests/helpers/admin.js';
import { expectError, PASSWORD } from '../../../../tests/helpers/auth.js';
import { invoicedProject, newKey, payApi } from '../../../../tests/helpers/billing.js';
import { clearSetting, setSetting } from '../../../../tests/helpers/linguists.js';
import {
  newClient,
  pricedService,
  sourceFile,
  type Client,
} from '../../../../tests/helpers/projects.js';
import { auditCount, type SignedInUser } from '../../../../tests/helpers/staff.js';
import { app } from '../../../app.js';
import { businessToday } from '../../../common/dates.js';
import { Decimal, formatMoney, roundMoney } from '../../../common/money.js';
import { prisma } from '../../../lib/prisma.js';
import { notificationsSettled } from '../../../services/notification.service.js';
import { normaliseReference } from './finance.service.js';

const api = request(app);
// These tests wait for staff notifications, which go to every matching staff member that the
// shared test database has gathered.
vi.setConfig({ testTimeout: 30_000 });
const THRESHOLD = 'finance.approval_threshold_minor';

let client: Client;
let serviceCode: string;
let finance: SignedInUser;
let viewer: SignedInUser;

beforeAll(async () => {
  [client, finance, viewer] = await Promise.all([
    newClient(),
    staffWith(['finance:view', 'finance:confirm_payment', 'finance:refund']),
    staffWith(['finance:view']),
  ]);
  serviceCode = (await pricedService()).code;
});
afterEach(async () => {
  await clearSetting(THRESHOLD);
});
afterAll(async () => {
  await prisma.$disconnect();
});

const record = (invoiceId: string, body: object, key: string | null = newKey(), user = finance) => {
  const req = api.post(`/api/v1/admin/invoices/${invoiceId}/record-payment`).set(user.auth);
  if (key) req.set('Idempotency-Key', key);
  return req.send(body);
};
const cash = (amount: string, reference = `R-${randomUUID().slice(0, 8)}`) => ({
  amount,
  method: 'cash',
  reference,
  received_at: new Date().toISOString(),
});

async function statuses(projectId: string) {
  const project = await prisma.projects.findUniqueOrThrow({
    where: { id: projectId },
    select: { status: true, service_requests: { select: { status: true } } },
  });
  return { project: project.status, requests: project.service_requests.map((r) => r.status) };
}

const invoice = (id: string) => prisma.invoices.findUniqueOrThrow({ where: { id } });

/** An awaiting-payment project with a pending bank transfer and a proof waiting for review. */
async function withProof() {
  const order = await invoicedProject(client, serviceCode);
  const start = await payApi(client, order.invoiceId, { method: 'bank_transfer' }, newKey());
  expect(start.status, JSON.stringify(start.body)).toBe(201);
  const file = await sourceFile(order.projectId, client.id, { kind: 'proof' });
  const proof = await api
    .post(`/api/v1/payments/${start.body.id}/proof`)
    .set(client.auth)
    .send({ file_id: file.id });
  expect(proof.status, JSON.stringify(proof.body)).toBe(201);
  return {
    ...order,
    paymentId: start.body.id as string,
    paymentReference: start.body.reference as string,
    proofId: proof.body.proof.id as string,
  };
}

async function defaultTaxRate(): Promise<Decimal> {
  const today = businessToday();
  const rows = await prisma.tax_rates.findMany({ where: { is_default: true } });
  const live = rows
    .filter((r) => r.effective_from <= today && (!r.effective_to || r.effective_to >= today))
    .sort((a, b) => b.effective_from.getTime() - a.effective_from.getTime())[0];
  return live?.rate_percent ?? new Decimal(0);
}

describe('access', () => {
  it('is staff only, and money actions need finance:confirm_payment or finance:refund', async () => {
    const order = await invoicedProject(client, serviceCode);
    expectError(await api.get('/api/v1/admin/invoices').set(client.auth), 403, 'PERMISSION_DENIED');
    expectError(
      await api.get('/api/v1/admin/finance/summary').set(client.auth),
      403,
      'PERMISSION_DENIED',
    );
    const nobody = await staffWith(['requests:view']);
    expectError(await adminGet(nobody, '/payments'), 403, 'PERMISSION_DENIED');

    expect((await adminGet(viewer, '/invoices')).status).toBe(200);
    expect((await adminGet(viewer, `/invoices/${order.invoiceId}`)).status).toBe(200);
    expectError(
      await adminPost(viewer, '/invoices', { project_id: order.projectId, items: [] }),
      403,
      'PERMISSION_DENIED',
    );
    expectError(
      await adminPost(viewer, `/invoices/${order.invoiceId}/send`),
      403,
      'PERMISSION_DENIED',
    );
    expectError(
      await adminPost(viewer, `/invoices/${order.invoiceId}/void`, { reason: 'Mistake' }),
      403,
      'PERMISSION_DENIED',
    );
    expectError(
      await record(order.invoiceId, cash('10'), newKey(), viewer),
      403,
      'PERMISSION_DENIED',
    );
    const confirmOnly = await staffWith(['finance:view', 'finance:confirm_payment']);
    expectError(
      await adminPost(confirmOnly, `/invoices/${order.invoiceId}/void`, { reason: 'Mistake' }),
      403,
      'PERMISSION_DENIED',
    );
    expectError(await adminGet(finance, '/invoices/not-a-uuid'), 400, 'VALIDATION_ERROR');
    expectError(await adminGet(finance, `/invoices/${randomUUID()}`), 404, 'NOT_FOUND');
  });
});

describe('payment proofs', () => {
  it('accepting a proof confirms the payment, pays the invoice and queues the work; twice is a no-op', async () => {
    const order = await withProof();
    expect(await statuses(order.projectId)).toEqual({
      project: 'awaiting_payment',
      requests: ['awaiting_payment'],
    });
    // The queue is oldest first and shared with other tests: find this proof by its payment.
    const listed = await adminGet(finance, `/payment-proofs?q=${order.paymentReference}`);
    expect(listed.status).toBe(200);
    expect((listed.body.results as { id: string }[]).map((p) => p.id)).toContain(order.proofId);
    expectError(
      await adminPost(viewer, `/payment-proofs/${order.proofId}/accept`),
      403,
      'PERMISSION_DENIED',
    );

    const res = await adminPost(finance, `/payment-proofs/${order.proofId}/accept`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({
      changed: true,
      proof: { status: 'accepted', payment: { status: 'confirmed' }, invoice: { status: 'paid' } },
    });
    expect(await statuses(order.projectId)).toEqual({ project: 'queued', requests: ['queued'] });
    const payment = await prisma.payments.findUniqueOrThrow({ where: { id: order.paymentId } });
    expect(payment.confirmed_by).toBe(finance.id);
    const history = await prisma.status_history.findMany({
      where: { entity_id: order.projectId, to_status: 'queued' },
    });
    expect(history).toEqual([expect.objectContaining({ changed_by: finance.id })]);
    expect(await auditCount(order.proofId, 'payment.proof.accept')).toBe(1);
    expect(await auditCount(order.paymentId, 'payment.confirm')).toBe(1);

    const again = await adminPost(finance, `/payment-proofs/${order.proofId}/accept`);
    expect(again.status).toBe(200);
    expect(again.body.changed).toBe(false);
    expect((await invoice(order.invoiceId)).amount_paid.toFixed(2)).toBe('1165.00');
    expect(await auditCount(order.paymentId, 'payment.confirm')).toBe(1);
    await notificationsSettled();
    expect(
      await prisma.notifications.count({
        where: { user_id: client.id, event_type: 'payment_confirmed', entity_id: order.paymentId },
      }),
    ).toBe(1);
  });

  it('rejecting a proof needs a reason, keeps the payment pending and tells the client', async () => {
    const order = await withProof();
    for (const body of [{}, { reason: '' }, { reason: 'Blurry', extra: 1 }]) {
      expectError(
        await adminPost(finance, `/payment-proofs/${order.proofId}/reject`, body),
        400,
        'VALIDATION_ERROR',
      );
    }
    const res = await adminPost(finance, `/payment-proofs/${order.proofId}/reject`, {
      reason: 'The amount on the slip is not readable',
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.proof).toMatchObject({
      status: 'rejected',
      reject_reason: 'The amount on the slip is not readable',
      payment: { status: 'pending' },
    });
    expectError(
      await adminPost(finance, `/payment-proofs/${order.proofId}/accept`),
      409,
      'PROOF_ALREADY_REVIEWED',
    );
    expect(await auditCount(order.proofId, 'payment.proof.reject')).toBe(1);
    await notificationsSettled();
    expect(
      await prisma.notifications.count({
        where: {
          user_id: client.id,
          event_type: 'payment_proof_rejected',
          entity_id: order.paymentId,
        },
      }),
    ).toBe(1);
  });
});

describe('payments', () => {
  it('confirms a bank transfer once (idempotent) and accepts its waiting proof', async () => {
    const order = await withProof();
    const res = await adminPost(finance, `/payments/${order.paymentId}/confirm`, {
      note: 'Seen on statement',
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({
      changed: true,
      payment: {
        status: 'confirmed',
        confirmed_by: { id: finance.id },
        proofs: [{ status: 'accepted' }],
      },
    });
    const again = await adminPost(finance, `/payments/${order.paymentId}/confirm`);
    expect(again.body.changed).toBe(false);
    expect((await invoice(order.invoiceId)).amount_paid.toFixed(2)).toBe('1165.00');
    expect(
      await prisma.status_history.count({
        where: { entity_id: order.paymentId, to_status: 'confirmed' },
      }),
    ).toBe(1);
    expect(await statuses(order.projectId)).toEqual({ project: 'queued', requests: ['queued'] });
    // Detail and list.
    const detail = await adminGet(viewer, `/payments/${order.paymentId}`);
    expect(detail.body).toMatchObject({
      method: 'bank_transfer',
      provider_response: expect.any(Object),
    });
    const list = await adminGet(viewer, `/payments?invoice=${order.invoiceId}`);
    expect(list.body.count).toBe(1);
  });

  it('rejects with a reason; provider payments are not confirmed by staff', async () => {
    const order = await withProof();
    expectError(
      await adminPost(finance, `/payments/${order.paymentId}/reject`, {}),
      400,
      'VALIDATION_ERROR',
    );
    const res = await adminPost(finance, `/payments/${order.paymentId}/reject`, {
      reason: 'No such transfer',
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.payment).toMatchObject({
      status: 'rejected',
      failure_reason: 'No such transfer',
      proofs: [{ status: 'rejected' }],
    });
    expectError(
      await adminPost(finance, `/payments/${order.paymentId}/confirm`),
      409,
      'PAYMENT_NOT_OPEN',
    );
    expect(await auditCount(order.paymentId, 'payment.reject')).toBe(1);
    await notificationsSettled();
    expect(
      await prisma.notifications.count({
        where: { user_id: client.id, event_type: 'payment_failed', entity_id: order.paymentId },
      }),
    ).toBe(1);

    const airtel = await prisma.payments.create({
      data: {
        invoice_id: order.invoiceId,
        client_user_id: client.id,
        method: 'airtel_money',
        idempotency_key: randomUUID(),
        amount: '1165.00',
        currency: 'MWK',
        status: 'pending',
      },
    });
    expectError(
      await adminPost(finance, `/payments/${airtel.id}/confirm`),
      409,
      'PAYMENT_NOT_MANUAL',
    );
  });
});

describe('record payment', () => {
  it('records cash in parts, never more than the balance; the last part queues the work', async () => {
    const order = await invoicedProject(client, serviceCode);
    expectError(await record(order.invoiceId, cash('100'), null), 400, 'IDEMPOTENCY_KEY_REQUIRED');
    for (const body of [
      { ...cash('100'), method: 'card' },
      { ...cash('100'), amount: '-5' },
      { ...cash('100'), amount: '1.234' },
      { ...cash('100'), received_at: 'yesterday' },
      { ...cash('100'), currency: 'MWK' },
      { ...cash('100'), reference: '   ' },
    ]) {
      expectError(await record(order.invoiceId, body), 400, 'VALIDATION_ERROR');
    }
    const over = expectError(
      await record(order.invoiceId, cash('1165.01')),
      422,
      'AMOUNT_EXCEEDS_BALANCE',
    );
    expect(over.details).toMatchObject({ balance: '1165.00', currency: 'MWK' });

    const key = newKey();
    const n = randomUUID().slice(0, 6).toUpperCase();
    const first = await record(order.invoiceId, cash('500', `  rcpt   ${n} `), key);
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    expect(first.body.payment).toMatchObject({
      status: 'confirmed',
      method: 'cash',
      amount: '500.00',
      provider_reference: `RCPT ${n}`,
      invoice: { status: 'partially_paid', balance: '665.00' },
    });
    expect(await statuses(order.projectId)).toEqual({
      project: 'awaiting_payment',
      requests: ['awaiting_payment'],
    });
    // Same key again: the same payment, nothing added.
    const replay = await record(order.invoiceId, cash('500', `rcpt ${n}`), key);
    expect(replay.status).toBe(200);
    expect(replay.body).toMatchObject({ replayed: true, payment: { id: first.body.payment.id } });
    expectError(
      await record(order.invoiceId, cash('100', `RCPT ${n}`), key),
      422,
      'IDEMPOTENCY_KEY_REUSED',
    );
    // Same reference with a new key: duplicate.
    expectError(
      await record(order.invoiceId, cash('100', `Rcpt ${n}`)),
      409,
      'DUPLICATE_PAYMENT_REFERENCE',
    );
    expectError(await record(order.invoiceId, cash('665.01')), 422, 'AMOUNT_EXCEEDS_BALANCE');

    const last = await record(order.invoiceId, { ...cash('665'), method: 'bank_transfer' });
    expect(last.status, JSON.stringify(last.body)).toBe(201);
    expect(last.body.payment.invoice).toMatchObject({ status: 'paid', balance: '0.00' });
    expect(await statuses(order.projectId)).toEqual({ project: 'queued', requests: ['queued'] });
    expect(await auditCount(first.body.payment.id as string, 'payment.record')).toBe(1);
    expectError(await record(order.invoiceId, cash('1')), 409, 'INVOICE_NOT_PAYABLE');
    expect(normaliseReference(' ab\t 12 ')).toBe('AB 12');
  });

  it('asks for the password again above finance.approval_threshold_minor', async () => {
    const order = await invoicedProject(client, serviceCode);
    await setSetting(THRESHOLD, { MWK: 50000, USD: 1000 });
    expect((await record(order.invoiceId, cash('500'))).status).toBe(201);
    const over = cash('600');
    expectError(await record(order.invoiceId, over), 403, 'REAUTH_REQUIRED');
    expectError(
      await record(order.invoiceId, { ...over, current_password: 'wrong-password' }),
      403,
      'REAUTH_REQUIRED',
    );
    const ok = await record(order.invoiceId, { ...over, current_password: PASSWORD });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(
      JSON.stringify(
        await prisma.audit_logs.findMany({
          where: { entity_id: ok.body.payment.id },
          select: { before_data: true, after_data: true },
        }),
      ),
    ).not.toContain(PASSWORD);

    const proof = await withProof();
    expectError(
      await adminPost(finance, `/payment-proofs/${proof.proofId}/accept`),
      403,
      'REAUTH_REQUIRED',
    );
    expect(
      (
        await adminPost(finance, `/payment-proofs/${proof.proofId}/accept`, {
          current_password: PASSWORD,
        })
      ).status,
    ).toBe(200);
  });
});

describe('invoices', () => {
  it('creates a draft from line items with server-computed tax, sends it, and the client then sees it', async () => {
    const order = await invoicedProject(client, serviceCode);
    for (const body of [
      { project_id: order.projectId },
      { project_id: order.projectId, currency: 'MWK', items: [] },
      {
        project_id: order.projectId,
        items: [{ description: 'Extra', quantity: 1, unit_price: 10 }],
      },
      {
        project_id: order.projectId,
        currency: 'EUR',
        items: [{ description: 'Extra', quantity: 1, unit_price: 10 }],
      },
      {
        project_id: order.projectId,
        currency: 'MWK',
        total: '1',
        items: [{ description: 'Extra', quantity: 1, unit_price: 10 }],
      },
      {
        project_id: order.projectId,
        currency: 'MWK',
        items: [{ description: 'Extra', quantity: 1, unit_price: -1 }],
      },
    ]) {
      expectError(await adminPost(finance, '/invoices', body), 400, 'VALIDATION_ERROR');
    }
    const res = await adminPost(finance, '/invoices', {
      project_id: order.projectId,
      currency: 'MWK',
      items: [
        { description: 'Rush surcharge', quantity: '2', unit_price: '250.555' },
        {
          description: 'Extra speaker',
          quantity: 1,
          unit_price: 99.99,
          service_request_id: order.requestId,
        },
      ],
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const rate = await defaultTaxRate();
    const subtotal = new Decimal('501.11').plus('99.99');
    const tax = roundMoney(subtotal.times(rate).dividedBy(100));
    expect(res.body).toMatchObject({
      status: 'draft',
      subtotal: '601.10',
      tax_total: formatMoney(tax),
      total: formatMoney(subtotal.plus(tax)),
      client: { id: client.id },
    });
    const id = res.body.id as string;
    expect(await auditCount(id, 'invoice.create')).toBe(1);
    expectError(await api.get(`/api/v1/invoices/${id}`).set(client.auth), 404, 'NOT_FOUND');

    const sent = await adminPost(finance, `/invoices/${id}/send`);
    expect(sent.status, JSON.stringify(sent.body)).toBe(200);
    expect(sent.body).toMatchObject({
      sent: true,
      invoice: { status: 'issued', due_at: expect.any(String) },
    });
    expect(sent.body.pdf_bytes).toBeGreaterThan(500);
    expect((await api.get(`/api/v1/invoices/${id}`).set(client.auth)).status).toBe(200);
    expect((await adminPost(finance, `/invoices/${id}/send`)).body.invoice.status).toBe('issued');
    expect(await auditCount(id, 'invoice.send')).toBe(2);
    await notificationsSettled();
    expect(
      await prisma.notifications.count({
        where: { user_id: client.id, event_type: 'invoice_sent', entity_id: id },
      }),
    ).toBe(2);

    const other = await invoicedProject(client, serviceCode);
    expectError(
      await adminPost(finance, '/invoices', {
        project_id: order.projectId,
        currency: 'MWK',
        items: [
          { description: 'Wrong', quantity: 1, unit_price: 1, service_request_id: other.requestId },
        ],
      }),
      422,
      'REQUEST_NOT_IN_PROJECT',
    );
    expectError(
      await adminPost(finance, '/invoices', {
        project_id: order.projectId,
        quote_id: order.quote.id,
      }),
      409,
      'QUOTE_ALREADY_INVOICED',
    );
  });

  it('voids only unpaid invoices, with a reason; a pending proof blocks', async () => {
    const paid = await invoicedProject(client, serviceCode);
    await record(paid.invoiceId, cash('1165'));
    expectError(
      await adminPost(finance, `/invoices/${paid.invoiceId}/void`, { reason: 'Mistake' }),
      409,
      'INVOICE_NOT_VOIDABLE',
    );
    const partial = await invoicedProject(client, serviceCode);
    await record(partial.invoiceId, cash('100'));
    expectError(
      await adminPost(finance, `/invoices/${partial.invoiceId}/void`, { reason: 'Mistake' }),
      409,
      'INVOICE_NOT_VOIDABLE',
    );
    const proof = await withProof();
    expectError(
      await adminPost(finance, `/invoices/${proof.invoiceId}/void`, { reason: 'Mistake' }),
      409,
      'PROOF_PENDING',
    );
    expectError(
      await adminPost(finance, `/invoices/${proof.invoiceId}/void`, {}),
      400,
      'VALIDATION_ERROR',
    );
  });

  it('a void is not a dead end: replacement invoice, recorded payment, work queued like an online payment', async () => {
    const order = await invoicedProject(client, serviceCode);
    const open = await payApi(client, order.invoiceId, { method: 'bank_transfer' }, newKey());
    const res = await adminPost(finance, `/invoices/${order.invoiceId}/void`, {
      reason: 'Wrong billing address',
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({
      invoice: { status: 'void' },
      project_status: 'awaiting_payment',
      note: expect.stringContaining('replacement invoice'),
    });
    expect(
      (await prisma.payments.findUniqueOrThrow({ where: { id: open.body.id as string } })).status,
    ).toBe('failed');
    expect(await auditCount(order.invoiceId, 'invoice.void')).toBe(1);
    expect(await statuses(order.projectId)).toEqual({
      project: 'awaiting_payment',
      requests: ['awaiting_payment'],
    });
    expectError(await record(order.invoiceId, cash('1')), 409, 'INVOICE_NOT_PAYABLE');

    // The accepted quote can be invoiced again once its invoice is void.
    const replacement = await adminPost(finance, '/invoices', {
      project_id: order.projectId,
      quote_id: order.quote.id,
    });
    expect(replacement.status, JSON.stringify(replacement.body)).toBe(201);
    expect(replacement.body).toMatchObject({
      status: 'draft',
      total: '1165.00',
      tax_total: '165.00',
    });
    const id = replacement.body.id as string;
    expect((await adminPost(finance, `/invoices/${id}/send`)).status).toBe(200);
    const paid = await record(id, cash('1165'));
    expect(paid.status, JSON.stringify(paid.body)).toBe(201);
    expect(await statuses(order.projectId)).toEqual({ project: 'queued', requests: ['queued'] });
    const history = await prisma.status_history.findMany({
      where: { entity_type: 'service_request', entity_id: order.requestId, to_status: 'queued' },
    });
    expect(history).toHaveLength(1);
  });
});

describe('finance summary', () => {
  it('totals a known fixture per currency for a scoped staff member', async () => {
    const scoped = await staffWith(['finance:view'], 'own');
    const a = await invoicedProject(client, serviceCode);
    const b = await withProof();
    await prisma.projects.updateMany({
      where: { id: { in: [a.projectId, b.projectId] } },
      data: { assigned_officer_id: scoped.id },
    });
    await record(a.invoiceId, cash('1165'));
    await prisma.invoices.update({
      where: { id: b.invoiceId },
      data: { due_at: new Date(businessToday().getTime() - 86_400_000) },
    });
    const res = await adminGet(scoped, '/finance/summary');
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({
      payouts_due: null,
      period: { from: expect.stringMatching(/-01$/) },
    });
    expect(res.body.by_currency).toEqual([
      {
        currency: 'MWK',
        invoiced: { amount: '2330.00', count: 2 },
        collected: { amount: '1165.00', count: 1 },
        outstanding: { amount: '1165.00', count: 1 },
        overdue: { amount: '1165.00', count: 1 },
        proofs_waiting: { amount: '1165.00', count: 1 },
      },
    ]);
    const past = await adminGet(scoped, '/finance/summary?from=2020-01-01&to=2020-01-31');
    expect(past.body.by_currency[0]).toMatchObject({
      invoiced: { count: 0 },
      collected: { count: 0 },
      outstanding: { count: 1 },
    });
    expectError(
      await adminGet(scoped, '/finance/summary?from=2026-02-10&to=2026-02-01'),
      400,
      'VALIDATION_ERROR',
    );
  });
});
