import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { expectError } from '../../../tests/helpers/auth.js';
import {
  createPromo,
  invoicedProject,
  newKey,
  payApi,
  setOrgRole,
} from '../../../tests/helpers/billing.js';
import { createOrganisation } from '../../../tests/helpers/files.js';
import {
  newClient,
  pricedService,
  relogin,
  verifyEmail,
  type Client,
} from '../../../tests/helpers/projects.js';
import { auditCount } from '../../../tests/helpers/staff.js';
import { app } from '../../app.js';
import { prisma } from '../../lib/prisma.js';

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
const pdfParser = (r: NodeJS.ReadableStream, cb: (err: Error | null, body: Buffer) => void) => {
  const chunks: Buffer[] = [];
  r.on('data', (c: Buffer) => chunks.push(c));
  r.on('end', () => cb(null, Buffer.concat(chunks)));
};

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
      .parse(pdfParser);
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
