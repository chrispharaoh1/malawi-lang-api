import { createHash } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { expectError } from '../../../tests/helpers/auth.js';
import {
  createPromo,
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
  verifyEmail,
  type Client,
} from '../../../tests/helpers/projects.js';
import { clearSetting, setSetting } from '../../../tests/helpers/linguists.js';
import { auditCount } from '../../../tests/helpers/staff.js';
import { app } from '../../app.js';
import { clearTestJobs, testJobs } from '../../jobs/queues.js';
import { prisma } from '../../lib/prisma.js';
import { storage } from '../../lib/storage.js';
import { storeInvoicePdf } from './invoices.service.js';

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
afterAll(async () => {
  await prisma.$disconnect();
});

const applyPromo = (client: Client, invoiceId: string, code: string) =>
  api.post(`/api/v1/invoices/${invoiceId}/promo`).set(client.auth).send({ code });
const removePromo = (client: Client, invoiceId: string) =>
  api.delete(`/api/v1/invoices/${invoiceId}/promo`).set(client.auth);

describe('GET /invoices', () => {
  it('lists and shows invoices with items, payments and balance; filters by status', async () => {
    const { invoiceId, projectId } = await invoicedProject(owner, serviceCode);

    const detail = await api.get(`/api/v1/invoices/${invoiceId}`).set(owner.auth);
    expect(detail.status, JSON.stringify(detail.body)).toBe(200);
    expect(detail.body).toMatchObject({
      id: invoiceId,
      project: { id: projectId },
      status: 'issued',
      currency: 'MWK',
      subtotal: '1000.00',
      discount_total: '0.00',
      tax_total: '165.00',
      total: '1165.00',
      amount_paid: '0.00',
      balance: '1165.00',
      tax_rate_percent: '16.50',
      promo: null,
      payments: [],
      items: [
        expect.objectContaining({ quantity: '10', unit_price: '100.00', line_total: '1000.00' }),
      ],
    });
    expect(detail.body.bill_to.tax_rate_percent).toBeUndefined();

    const list = await api.get('/api/v1/invoices?status=issued&page_size=100').set(owner.auth);
    expect(list.status).toBe(200);
    expect((list.body.results as { id: string }[]).some((i) => i.id === invoiceId)).toBe(true);
    const paid = await api.get('/api/v1/invoices?status=paid').set(owner.auth);
    expect((paid.body.results as { id: string }[]).some((i) => i.id === invoiceId)).toBe(false);
    // Organisation members see it too.
    expect((await api.get(`/api/v1/invoices/${invoiceId}`).set(member.auth)).status).toBe(200);
  });

  it('404 for other clients, 400 for invalid filters', async () => {
    const { invoiceId } = await invoicedProject(owner, serviceCode);
    expectError(
      await api.get(`/api/v1/invoices/${invoiceId}`).set(stranger.auth),
      404,
      'NOT_FOUND',
    );
    const list = await api.get('/api/v1/invoices').set(stranger.auth);
    expect((list.body.results as { id: string }[]).some((i) => i.id === invoiceId)).toBe(false);
    expectError(
      await api.get('/api/v1/invoices?status=draft').set(owner.auth),
      400,
      'VALIDATION_ERROR',
    );
    expectError(
      await api.get('/api/v1/invoices?page_size=500').set(owner.auth),
      400,
      'VALIDATION_ERROR',
    );
  });

  it('GET /invoices/{id}/pdf returns a PDF', async () => {
    const { invoiceId } = await invoicedProject(owner, serviceCode);
    const res = await api
      .get(`/api/v1/invoices/${invoiceId}/pdf`)
      .set(owner.auth)
      .buffer(true)
      .parse(binaryParser);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('application/pdf');
    expect((res.body as Buffer).subarray(0, 5).toString()).toBe('%PDF-');
    expectError(
      await api.get(`/api/v1/invoices/${invoiceId}/pdf`).set(stranger.auth),
      404,
      'NOT_FOUND',
    );
  });
});

describe('promo codes', () => {
  it('applies a valid promo: discount, tax recalculated, redemption and used_count', async () => {
    const { invoiceId } = await invoicedProject(owner, serviceCode);
    const promo = await createPromo({ discount_value: '10', max_uses: 5 });

    const res = await applyPromo(owner, invoiceId, promo.code.toLowerCase());
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    // 1000 - 10% = 900; tax 16.5% of 900 = 148.50; total 1048.50
    expect(res.body).toMatchObject({
      discount_total: '100.00',
      tax_total: '148.50',
      total: '1048.50',
      balance: '1048.50',
      promo_code: promo.code,
    });
    const stored = await prisma.promo_codes.findUniqueOrThrow({ where: { id: promo.id } });
    expect(stored.used_count).toBe(1);
    const redemption = await prisma.promo_redemptions.findFirstOrThrow({
      where: { promo_code_id: promo.id, invoice_id: invoiceId },
    });
    expect(redemption.discount_amount.toFixed(2)).toBe('100.00');
    expect(await auditCount(invoiceId, 'invoice.promo.apply')).toBe(1);

    // Only one promo per invoice.
    const other = await createPromo();
    expectError(await applyPromo(owner, invoiceId, other.code), 409, 'PROMO_NOT_ALLOWED');
  });

  it('422 PROMO_NOT_VALID with the reason', async () => {
    const { invoiceId } = await invoicedProject(owner, serviceCode);
    const yesterday = new Date(Date.now() - 86_400_000);
    const cases: [Promise<{ code: string }>, string][] = [
      [createPromo({ is_active: false }), 'not active'],
      [createPromo({ valid_to: yesterday }), 'expired'],
      [createPromo({ valid_from: new Date(Date.now() + 86_400_000) }), 'not valid yet'],
      [createPromo({ min_order: '5000' }), 'minimum order'],
      [createPromo({ applies_to: { services: ['some_other_service'] } }), 'does not apply'],
      [createPromo({ currency: 'USD', discount_type: 'fixed', discount_value: '5' }), 'USD'],
      [createPromo({ max_uses: 1, used_count: 1 }), 'usage limit'],
    ];
    for (const [created, reason] of cases) {
      const promo = await created;
      const error = expectError(
        await applyPromo(owner, invoiceId, promo.code),
        422,
        'PROMO_NOT_VALID',
      );
      expect(error.message).toContain(reason);
      expect(error.details).toMatchObject({ reason: error.message });
    }
    expectError(await applyPromo(owner, invoiceId, 'NO-SUCH-CODE'), 422, 'PROMO_NOT_VALID');
    expectError(
      await api.post(`/api/v1/invoices/${invoiceId}/promo`).set(owner.auth).send({ code: '' }),
      400,
      'VALIDATION_ERROR',
    );
    const unchanged = await api.get(`/api/v1/invoices/${invoiceId}`).set(owner.auth);
    expect(unchanged.body.total).toBe('1165.00');
  });

  it('a promo for this service only discounts its lines', async () => {
    const { invoiceId } = await invoicedProject(owner, serviceCode);
    const promo = await createPromo({
      discount_type: 'fixed',
      discount_value: '250',
      applies_to: { services: [serviceCode] },
    });
    const res = await applyPromo(owner, invoiceId, promo.code);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    // 1000 - 250 = 750; tax 123.75; total 873.75
    expect(res.body).toMatchObject({
      discount_total: '250.00',
      tax_total: '123.75',
      total: '873.75',
    });
  });

  it('max_uses race: two invoices at once for the last use, only one gets it', async () => {
    const [a, b] = await Promise.all([
      invoicedProject(owner, serviceCode),
      invoicedProject(owner, serviceCode),
    ]);
    const promo = await createPromo({ max_uses: 1 });
    const results = await Promise.all([
      applyPromo(owner, a.invoiceId, promo.code),
      applyPromo(owner, b.invoiceId, promo.code),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 422]);
    const loser = results.find((r) => r.status === 422)!;
    expect(loser.body.error.code).toBe('PROMO_NOT_VALID');
    const stored = await prisma.promo_codes.findUniqueOrThrow({ where: { id: promo.id } });
    expect(stored.used_count).toBe(1);
    expect(await prisma.promo_redemptions.count({ where: { promo_code_id: promo.id } })).toBe(1);
  });

  it('removing the promo restores the totals and gives the use back', async () => {
    const { invoiceId } = await invoicedProject(owner, serviceCode);
    const promo = await createPromo({ discount_value: '15', max_uses: 3 });
    expect((await applyPromo(owner, invoiceId, promo.code)).status).toBe(200);

    expectError(await removePromo(member, invoiceId), 403, 'PROJECT_OWNER_ONLY');
    const res = await removePromo(owner, invoiceId);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({
      discount_total: '0.00',
      tax_total: '165.00',
      total: '1165.00',
      promo_code: null,
    });
    const stored = await prisma.promo_codes.findUniqueOrThrow({ where: { id: promo.id } });
    expect(stored.used_count).toBe(0);
    expect(await prisma.promo_redemptions.count({ where: { invoice_id: invoiceId } })).toBe(0);
    expect(await auditCount(invoiceId, 'invoice.promo.remove')).toBe(1);
    expectError(await removePromo(owner, invoiceId), 409, 'PROMO_NOT_ALLOWED');
  });

  it('403 for members without a billing role, 404 for strangers, 409 while a payment runs', async () => {
    const { invoiceId } = await invoicedProject(owner, serviceCode);
    const promo = await createPromo();
    expectError(await applyPromo(member, invoiceId, promo.code), 403, 'PROJECT_OWNER_ONLY');
    expectError(await applyPromo(stranger, invoiceId, promo.code), 404, 'NOT_FOUND');

    const pay = await payApi(
      owner,
      invoiceId,
      { method: 'airtel_money', payer_phone: '0991234567' },
      newKey(),
    );
    expect(pay.status, JSON.stringify(pay.body)).toBe(201);
    expectError(await applyPromo(owner, invoiceId, promo.code), 409, 'PROMO_NOT_ALLOWED');
  });
});

describe('frozen invoice PDF', () => {
  const download = (client: Client, invoiceId: string) =>
    api.get(`/api/v1/invoices/${invoiceId}/pdf`).set(client.auth).buffer(true).parse(binaryParser);

  it('stores the PDF at issue and serves that copy, even after business settings change', async () => {
    const { invoiceId, projectId } = await invoicedProject(owner, serviceCode);
    const invoice = await prisma.invoices.findUniqueOrThrow({
      where: { id: invoiceId },
      select: { pdf_file_id: true, billing_snapshot: true },
    });
    expect(invoice.pdf_file_id).not.toBeNull();
    // Our details at issue are in the snapshot, not in bill_to.
    expect(invoice.billing_snapshot).toMatchObject({
      issuer: { business_name: expect.any(String) },
    });
    const detail = await api.get(`/api/v1/invoices/${invoiceId}`).set(owner.auth);
    expect(detail.body.bill_to).not.toHaveProperty('issuer');

    const file = await prisma.files.findUniqueOrThrow({
      where: { id: invoice.pdf_file_id! },
      select: { project_id: true, uploaded_by: true, kind: true, checksum_sha256: true },
    });
    expect(file).toMatchObject({ project_id: null, uploaded_by: null, kind: 'asset' });

    const first = await download(owner, invoiceId);
    expect(first.status).toBe(200);
    expect(
      createHash('sha256')
        .update(first.body as Buffer)
        .digest('hex'),
    ).toBe(file.checksum_sha256);

    await setSetting('business.name', `Renamed Business ${Date.now()}`);
    try {
      const second = await download(owner, invoiceId);
      expect(second.status).toBe(200);
      expect(Buffer.compare(second.body as Buffer, first.body as Buffer)).toBe(0);
    } finally {
      await clearSetting('business.name');
    }

    // Not an extra file in the client's project file list.
    const files = await api.get(`/api/v1/projects/${projectId}/files`).set(owner.auth);
    expect(files.status, JSON.stringify(files.body)).toBe(200);
    expect((files.body.results as { id: string }[]).map((f) => f.id)).not.toContain(
      invoice.pdf_file_id,
    );
  });

  it('queues a retry job when the first render fails, and the job stores it', async () => {
    const spy = vi
      .spyOn(storage(), 'putObject')
      .mockRejectedValueOnce(new Error('storage unavailable'));
    clearTestJobs();
    let invoiceId: string;
    try {
      ({ invoiceId } = await invoicedProject(owner, serviceCode));
    } finally {
      spy.mockRestore();
    }
    expect(
      (
        await prisma.invoices.findUniqueOrThrow({
          where: { id: invoiceId },
          select: { pdf_file_id: true },
        })
      ).pdf_file_id,
    ).toBeNull();
    const job = testJobs().find((j) => j.name === 'invoice-pdf');
    expect(job?.data).toEqual({ invoiceId });

    // The job (pg-boss retries it on failure) stores the copy; running it again changes nothing.
    const key = await storeInvoicePdf(invoiceId);
    expect(key).toMatch(new RegExp(`^invoices/${invoiceId}/`));
    expect(await storeInvoicePdf(invoiceId)).toBe(key);
    expect((await download(owner, invoiceId)).status).toBe(200);
  });
});
