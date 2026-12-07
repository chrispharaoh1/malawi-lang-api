import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { expectError } from '../../../tests/helpers/auth.js';
import {
  invoicedProject,
  newKey,
  payApi,
  setOrgRole,
  binaryParser,
} from '../../../tests/helpers/billing.js';
import { createOrganisation } from '../../../tests/helpers/files.js';
import {
  newClient,
  pricedService,
  relogin,
  sourceFile,
  verifyEmail,
  type Client,
} from '../../../tests/helpers/projects.js';
import { auditCount } from '../../../tests/helpers/staff.js';
import { app } from '../../app.js';
import { setPaymentProviderForTests } from '../../lib/payments/index.js';
import type { PaymentProvider } from '../../lib/payments/provider.interface.js';
import { simulatorProvider } from '../../lib/payments/simulator.js';
import { prisma } from '../../lib/prisma.js';
import { applyProviderResult, resetStatusChecksForTests } from './payments.service.js';

const api = request(app);

let owner: Client;
let member: Client;
let stranger: Client;
let serviceCode: string;

beforeAll(async () => {
  owner = await newClient();
  member = await newClient();
  stranger = await newClient();
  await createOrganisation([owner.id, member.id]);
  await setOrgRole(member.id, 'member');
  await verifyEmail(member.id);
  await Promise.all([relogin(owner), relogin(member)]);
  serviceCode = (await pricedService()).code;
});
afterEach(() => {
  setPaymentProviderForTests(null);
  resetStatusChecksForTests();
});
afterAll(async () => {
  await prisma.$disconnect();
});

const airtel = (phone = '0991234567') => ({ method: 'airtel_money', payer_phone: phone });
const getPayment = (client: Client, id: string) =>
  api.get(`/api/v1/payments/${id}`).set(client.auth);

/** The simulator, counting initiate calls. */
function countingProvider() {
  const counter = { initiate: 0 };
  const provider: PaymentProvider = {
    ...simulatorProvider,
    initiate: (input) => {
      counter.initiate += 1;
      return simulatorProvider.initiate(input);
    },
  };
  setPaymentProviderForTests(provider);
  return counter;
}

describe('POST /invoices/{id}/payments: validation and idempotency', () => {
  it('400 IDEMPOTENCY_KEY_REQUIRED without a valid key; 400 for invalid bodies', async () => {
    const { invoiceId } = await invoicedProject(owner, serviceCode);
    expectError(await payApi(owner, invoiceId, airtel()), 400, 'IDEMPOTENCY_KEY_REQUIRED');
    expectError(await payApi(owner, invoiceId, airtel(), 'short'), 400, 'IDEMPOTENCY_KEY_REQUIRED');
    expectError(
      await payApi(owner, invoiceId, airtel(), 'x'.repeat(65)),
      400,
      'IDEMPOTENCY_KEY_REQUIRED',
    );

    expectError(
      await payApi(owner, invoiceId, { method: 'airtel_money' }, newKey()),
      400,
      'VALIDATION_ERROR',
    );
    expectError(await payApi(owner, invoiceId, airtel('12345'), newKey()), 400, 'VALIDATION_ERROR');
    expectError(
      // Cash is recorded by staff only; clients may use any method offered online.
      await payApi(owner, invoiceId, { method: 'cash' }, newKey()),
      422,
      'METHOD_NOT_AVAILABLE',
    );
    expectError(
      await payApi(owner, invoiceId, { ...airtel(), amount: '1165.001' }, newKey()),
      400,
      'VALIDATION_ERROR',
    );
    expectError(
      await payApi(owner, invoiceId, { ...airtel(), tip: 1 }, newKey()),
      400,
      'VALIDATION_ERROR',
    );
    expectError(
      await payApi(owner, invoiceId, { method: 'wallet' }, newKey()),
      422,
      'METHOD_NOT_AVAILABLE',
    );
  });

  it('a replay with the same key returns the same payment and calls the provider once', async () => {
    const counter = countingProvider();
    const { invoiceId } = await invoicedProject(owner, serviceCode);
    const key = newKey();

    const first = await payApi(owner, invoiceId, airtel('0991 234 567'), key);
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    expect(first.headers['idempotent-replayed']).toBeUndefined();
    expect(first.body).toMatchObject({
      method: 'airtel_money',
      status: 'pending',
      amount: '1165.00',
      currency: 'MWK',
      provider: 'simulator',
      payer_phone: '**********567',
    });
    expect(first.body.provider_reference).toMatch(/^SIM-m-/);
    // The screen follows next_action: approve on the phone, then poll the payment.
    expect(first.body.next_action).toEqual({
      type: 'approve_on_phone',
      url: null,
      poll_url: `/api/v1/payments/${first.body.id}`,
      poll_after_seconds: 3,
    });

    const again = await payApi(owner, invoiceId, airtel('+265991234567'), key);
    expect(again.status).toBe(201);
    expect(again.headers['idempotent-replayed']).toBe('true');
    expect(again.body.id).toBe(first.body.id);
    expect(counter.initiate).toBe(1);

    const stored = await prisma.payments.findUniqueOrThrow({
      where: { id: first.body.id as string },
    });
    expect(stored.payer_phone).toBe('+265991234567');
    expect(stored.idempotency_key).toMatch(/^[a-f0-9]{64}$/);
    expect(stored.idempotency_key).not.toContain(key);
    expect(JSON.stringify(stored.provider_response)).not.toContain('991234567');
    expect(await prisma.payments.count({ where: { invoice_id: invoiceId } })).toBe(1);
  });

  it('422 IDEMPOTENCY_KEY_REUSED for the same key with other details', async () => {
    const { invoiceId } = await invoicedProject(owner, serviceCode);
    const key = newKey();
    expect((await payApi(owner, invoiceId, airtel(), key)).status).toBe(201);
    expectError(
      await payApi(owner, invoiceId, airtel('0881234567'), key),
      422,
      'IDEMPOTENCY_KEY_REUSED',
    );
    expectError(
      await payApi(owner, invoiceId, { method: 'tnm_mpamba', payer_phone: '0991234567' }, key),
      422,
      'IDEMPOTENCY_KEY_REUSED',
    );
    expectError(
      await payApi(owner, invoiceId, { ...airtel(), amount: '1' }, key),
      422,
      'IDEMPOTENCY_KEY_REUSED',
    );
  });

  it('two different keys at once: one payment and one 409 PAYMENT_IN_PROGRESS', async () => {
    const { invoiceId } = await invoicedProject(owner, serviceCode);
    const results = await Promise.all([
      payApi(owner, invoiceId, airtel(), newKey()),
      payApi(owner, invoiceId, airtel(), newKey()),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(results.find((r) => r.status === 409)!.body.error.code).toBe('PAYMENT_IN_PROGRESS');
    expect(await prisma.payments.count({ where: { invoice_id: invoiceId } })).toBe(1);
  });

  it('422 AMOUNT_MISMATCH unless the amount is the balance', async () => {
    const { invoiceId } = await invoicedProject(owner, serviceCode);
    const error = expectError(
      await payApi(owner, invoiceId, { ...airtel(), amount: '500.00' }, newKey()),
      422,
      'AMOUNT_MISMATCH',
    );
    expect(error.details).toMatchObject({ balance: '1165.00', currency: 'MWK' });
    const ok = await payApi(owner, invoiceId, { ...airtel(), amount: 1165 }, newKey());
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
  });

  it('403 for members without a billing role, 404 for strangers', async () => {
    const { invoiceId } = await invoicedProject(owner, serviceCode);
    expectError(await payApi(member, invoiceId, airtel(), newKey()), 403, 'PROJECT_OWNER_ONLY');
    expectError(await payApi(stranger, invoiceId, airtel(), newKey()), 404, 'NOT_FOUND');
  });
});

describe('simulator results through GET /payments/{id}', () => {
  it('confirms: invoice paid, project and requests queued, receipt available', async () => {
    const { invoiceId, projectId, requestId } = await invoicedProject(owner, serviceCode);
    const start = await payApi(owner, invoiceId, airtel(), newKey());
    expect(start.status, JSON.stringify(start.body)).toBe(201);
    const paymentId = start.body.id as string;

    // Not confirmed yet: no receipt.
    expectError(
      await api.get(`/api/v1/payments/${paymentId}/receipt`).set(owner.auth),
      409,
      'RECEIPT_NOT_AVAILABLE',
    );

    const polled = await getPayment(owner, paymentId);
    expect(polled.status, JSON.stringify(polled.body)).toBe(200);
    expect(polled.body).toMatchObject({
      status: 'confirmed',
      invoice: { status: 'paid', amount_paid: '1165.00', balance: '0.00' },
    });
    const invoice = await prisma.invoices.findUniqueOrThrow({ where: { id: invoiceId } });
    expect(invoice.status).toBe('paid');
    expect(invoice.paid_at).not.toBeNull();
    const project = await prisma.projects.findUniqueOrThrow({ where: { id: projectId } });
    const req = await prisma.service_requests.findUniqueOrThrow({ where: { id: requestId } });
    expect(project.status).toBe('queued');
    expect(req.status).toBe('queued');
    expect(await auditCount(paymentId, 'payment.confirm')).toBe(1);

    const receipt = await api
      .get(`/api/v1/payments/${paymentId}/receipt`)
      .set(owner.auth)
      .buffer(true)
      .parse(binaryParser);
    expect(receipt.status).toBe(200);
    expect(receipt.headers['content-type']).toContain('application/pdf');
    expect((receipt.body as Buffer).subarray(0, 5).toString()).toBe('%PDF-');

    // A paid invoice cannot be paid again.
    expectError(await payApi(owner, invoiceId, airtel(), newKey()), 409, 'INVOICE_NOT_PAYABLE');
  });

  it('fails for payer phones ending in 0000, with the reason', async () => {
    const { invoiceId } = await invoicedProject(owner, serviceCode);
    const start = await payApi(owner, invoiceId, airtel('0991230000'), newKey());
    expect(start.status).toBe(201);
    const polled = await getPayment(owner, start.body.id as string);
    expect(polled.body.status).toBe('failed');
    expect(polled.body.failure_reason).toContain('0000');
    const invoice = await prisma.invoices.findUniqueOrThrow({ where: { id: invoiceId } });
    expect(invoice.status).toBe('issued');
    expectError(
      await api.get(`/api/v1/payments/${start.body.id as string}/receipt`).set(owner.auth),
      409,
      'RECEIPT_NOT_AVAILABLE',
    );
    // The failed payment no longer blocks a new one.
    expect((await payApi(owner, invoiceId, airtel(), newKey())).status).toBe(201);
  });

  it('card payments get a checkout_url', async () => {
    const { invoiceId } = await invoicedProject(owner, serviceCode);
    const start = await payApi(owner, invoiceId, { method: 'card' }, newKey());
    expect(start.status, JSON.stringify(start.body)).toBe(201);
    expect(start.body.checkout_url).toMatch(/^https:\/\/simulator\.invalid\/checkout\//);
    expect(start.body.payer_phone).toBeNull();
  });

  it('GET /payments lists own and organisation payments only', async () => {
    const { invoiceId } = await invoicedProject(owner, serviceCode);
    const start = await payApi(owner, invoiceId, airtel(), newKey());
    const ids = (res: request.Response) => (res.body.results as { id: string }[]).map((p) => p.id);
    const mine = await api.get(`/api/v1/payments?invoice_id=${invoiceId}`).set(owner.auth);
    expect(mine.status).toBe(200);
    expect(ids(mine)).toEqual([start.body.id]);
    const theirs = await api.get(`/api/v1/payments?invoice_id=${invoiceId}`).set(member.auth);
    expect(ids(theirs)).toEqual([start.body.id]);
    const other = await api.get(`/api/v1/payments?invoice_id=${invoiceId}`).set(stranger.auth);
    expect(ids(other)).toEqual([]);
    expectError(await getPayment(stranger, start.body.id as string), 404, 'NOT_FOUND');
    expectError(
      await api.get('/api/v1/payments?status=done').set(owner.auth),
      400,
      'VALIDATION_ERROR',
    );
  });
});

describe('applyProviderResult', () => {
  it('called twice and concurrently, changes things once', async () => {
    const { invoiceId } = await invoicedProject(owner, serviceCode);
    const start = await payApi(owner, invoiceId, airtel(), newKey());
    const paymentId = start.body.id as string;
    const confirmed = {
      status: 'confirmed' as const,
      failureReason: null,
      response: { test: true },
    };

    const results = await Promise.all([
      applyProviderResult(paymentId, confirmed),
      applyProviderResult(paymentId, confirmed),
    ]);
    expect(results.filter((r) => r.changed)).toHaveLength(1);
    expect(await applyProviderResult(paymentId, confirmed)).toEqual({
      changed: false,
      status: 'confirmed',
    });
    // A confirmed payment never changes again.
    expect(
      await applyProviderResult(paymentId, {
        status: 'failed',
        failureReason: 'late',
        response: {},
      }),
    ).toEqual({ changed: false, status: 'confirmed' });

    const invoice = await prisma.invoices.findUniqueOrThrow({ where: { id: invoiceId } });
    expect(invoice.amount_paid.toFixed(2)).toBe('1165.00');
    expect(invoice.status).toBe('paid');
    expect(await auditCount(paymentId, 'payment.confirm')).toBe(1);
    expect(
      await prisma.status_history.count({
        where: { entity_id: paymentId, to_status: 'confirmed' },
      }),
    ).toBe(1);
  });
});

describe('bank transfers and proofs', () => {
  it('returns bank details and the reference; accepts a proof; a proof under review blocks', async () => {
    const { invoiceId, projectId } = await invoicedProject(owner, serviceCode);
    const start = await payApi(owner, invoiceId, { method: 'bank_transfer' }, newKey());
    expect(start.status, JSON.stringify(start.body)).toBe(201);
    expect(start.body).toMatchObject({ status: 'pending', provider: null });
    expect(start.body.bank_transfer.payment_reference).toBe(start.body.reference);
    expect('bank_details' in start.body.bank_transfer).toBe(true);
    const paymentId = start.body.id as string;
    expect(start.body.next_action).toMatchObject({
      type: 'upload_proof',
      url: `/api/v1/payments/${paymentId}/proof`,
    });
    const proof = (client: Client, fileId: string) =>
      api.post(`/api/v1/payments/${paymentId}/proof`).set(client.auth).send({ file_id: fileId });

    const wrongKind = await sourceFile(projectId, owner.id);
    expectError(await proof(owner, wrongKind.id), 400, 'VALIDATION_ERROR');
    const uploading = await sourceFile(projectId, owner.id, {
      kind: 'proof',
      uploadStatus: 'uploading',
    });
    expectError(await proof(owner, uploading.id), 400, 'VALIDATION_ERROR');
    expectError(await proof(owner, 'not-a-uuid'), 400, 'VALIDATION_ERROR');
    const file = await sourceFile(projectId, owner.id, { kind: 'proof' });
    expectError(await proof(member, file.id), 403, 'PROJECT_OWNER_ONLY');

    const res = await proof(owner, file.id);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.proof.status).toBe('pending');
    expect(
      await prisma.payment_proofs.count({ where: { payment_id: paymentId, status: 'pending' } }),
    ).toBe(1);
    expectError(await proof(owner, file.id), 409, 'PROOF_ALREADY_SUBMITTED');
    // Proof under review: nothing to do but wait.
    const waiting = await api.get(`/api/v1/payments/${paymentId}`).set(owner.auth);
    expect(waiting.body.next_action.type).toBe('wait');

    // Proof under review: a new payment is blocked.
    expectError(await payApi(owner, invoiceId, airtel(), newKey()), 409, 'PAYMENT_IN_PROGRESS');
  });

  it('a pending bank transfer without proof is replaced by a new payment', async () => {
    const { invoiceId } = await invoicedProject(owner, serviceCode);
    const bank = await payApi(owner, invoiceId, { method: 'bank_transfer' }, newKey());
    const mobile = await payApi(owner, invoiceId, airtel(), newKey());
    expect(mobile.status, JSON.stringify(mobile.body)).toBe(201);
    const old = await prisma.payments.findUniqueOrThrow({ where: { id: bank.body.id as string } });
    expect(old).toMatchObject({ status: 'failed', failure_reason: 'replaced' });
    // Proof is only for pending bank transfers.
    const res = await api
      .post(`/api/v1/payments/${mobile.body.id as string}/proof`)
      .set(owner.auth)
      .send({ file_id: crypto.randomUUID() });
    expectError(res, 409, 'PROOF_NOT_ALLOWED');
  });

  it('an initiated payment older than 10 minutes without a provider reference is abandoned', async () => {
    const { invoiceId } = await invoicedProject(owner, serviceCode);
    const invoice = await prisma.invoices.findUniqueOrThrow({ where: { id: invoiceId } });
    const stale = await prisma.payments.create({
      data: {
        invoice_id: invoiceId,
        client_user_id: owner.id,
        method: 'airtel_money',
        provider: 'simulator',
        idempotency_key: `test-${crypto.randomUUID()}`,
        amount: invoice.total,
        currency: invoice.currency,
        status: 'initiated',
        initiated_at: new Date(Date.now() - 11 * 60_000),
      },
    });
    const fresh = await prisma.payments.create({
      data: {
        invoice_id: invoiceId,
        client_user_id: owner.id,
        method: 'airtel_money',
        idempotency_key: `test-${crypto.randomUUID()}`,
        amount: invoice.total,
        currency: invoice.currency,
        status: 'initiated',
      },
    });
    // A recent initiated payment still blocks.
    expectError(await payApi(owner, invoiceId, airtel(), newKey()), 409, 'PAYMENT_IN_PROGRESS');
    await prisma.payments.update({ where: { id: fresh.id }, data: { status: 'failed' } });

    const res = await payApi(owner, invoiceId, airtel(), newKey());
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const old = await prisma.payments.findUniqueOrThrow({ where: { id: stale.id } });
    expect(old).toMatchObject({ status: 'failed', failure_reason: 'abandoned' });
  });
});
