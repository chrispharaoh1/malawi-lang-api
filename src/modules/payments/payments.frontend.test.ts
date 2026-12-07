import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { makeQuote } from '../../../scripts/lib/make-quote.js';
import { expectError } from '../../../tests/helpers/auth.js';
import {
  TEST_TAX_RATE,
  acceptQuoteApi,
  invoicedProject,
  newKey,
  payApi,
} from '../../../tests/helpers/billing.js';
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
import { app } from '../../app.js';
import { env } from '../../config/env.js';
import { setPaymentProviderForTests } from '../../lib/payments/index.js';
import { setPaypalFetchForTests } from '../../lib/payments/paypal.js';
import type { InitiateInput } from '../../lib/payments/provider.interface.js';
import { simulatorProvider } from '../../lib/payments/simulator.js';
import { prisma } from '../../lib/prisma.js';
import { expireStalePayments, resetStatusChecksForTests } from './payments.service.js';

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
afterEach(() => {
  setPaymentProviderForTests(null);
  resetStatusChecksForTests();
});
afterAll(async () => {
  await prisma.$disconnect();
});

/** A USD project (10 x 2 USD = 20.00 + 16.5% tax = 23.30) with its issued invoice. */
async function usdInvoice(owner: Client) {
  const project = await createProjectApi(owner, { currency: 'USD' });
  expect(project.status, JSON.stringify(project.body)).toBe(201);
  const projectId = project.body.id as string;
  const file = await sourceFile(projectId, owner.id);
  const req = await addRequestApi(owner, projectId, {
    file_id: file.id,
    service: serviceCode,
    source_language: 'ny',
    quantity: 10,
  });
  expect(req.status, JSON.stringify(req.body)).toBe(201);
  const submitted = await api
    .post(`/api/v1/projects/${projectId}/submit`)
    .set(owner.auth)
    .send({ accept_terms: true, terms_version: '2026-01' });
  expect(submitted.status, JSON.stringify(submitted.body)).toBe(200);
  const quote = await makeQuote(prisma, projectId, { taxRatePercent: TEST_TAX_RATE });
  expect(quote.currency).toBe('USD');
  const accepted = await acceptQuoteApi(owner, quote.id);
  expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
  return { projectId, invoiceId: accepted.body.invoice.id as string };
}

describe('redirect payments: next_action and server-built URLs', () => {
  it('card answers next_action redirect; return and cancel URLs come from APP_URL', async () => {
    const seen: InitiateInput[] = [];
    setPaymentProviderForTests({
      ...simulatorProvider,
      initiate: (input) => {
        seen.push(input);
        return simulatorProvider.initiate(input);
      },
    });
    const { invoiceId } = await invoicedProject(client, serviceCode);
    const res = await api
      .post(`/api/v1/invoices/${invoiceId}/payments`)
      .set(client.auth)
      .set('Accept-Language', 'ny')
      .set('Idempotency-Key', newKey())
      .send({ method: 'card' });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.next_action).toMatchObject({
      type: 'redirect',
      url: expect.stringMatching(/^https:\/\/simulator\.invalid\/checkout\//),
    });
    expect(res.body).toMatchObject({
      amount: '1165.00',
      currency: 'MWK',
      invoice_amount: '1165.00',
      invoice_currency: 'MWK',
      exchange_rate: null,
    });
    expect(typeof res.body.expires_at).toBe('string');
    const base = `${env.APP_URL.replace(/\/+$/, '')}/ny/invoices/${invoiceId}`;
    expect(seen).toHaveLength(1);
    expect(seen[0].returnUrl).toBe(`${base}/pay/return?payment=${res.body.id}`);
    expect(seen[0].cancelUrl).toBe(`${base}/pay?payment=${res.body.id}`);
  });

  it('refuses client-supplied URLs and unknown methods', async () => {
    const { invoiceId } = await invoicedProject(client, serviceCode);
    expectError(
      await payApi(client, invoiceId, { method: 'card', return_url: 'https://evil.example' }, newKey()),
      400,
      'VALIDATION_ERROR',
    );
    const unknown = expectError(
      await payApi(client, invoiceId, { method: 'crypto_coins' }, newKey()),
      422,
      'METHOD_NOT_AVAILABLE',
    );
    expect(unknown.details).toMatchObject({ available_methods: expect.arrayContaining(['card']) });
  });
});

describe('GET /invoices/{id}/payment-options', () => {
  it('lists the methods with the amount in the invoice currency', async () => {
    await setSetting('payments.bank_details', { bank_name: 'Test Bank', account_number: '123' });
    try {
      const { invoiceId } = await invoicedProject(client, serviceCode);
      const res = await api.get(`/api/v1/invoices/${invoiceId}/payment-options`).set(client.auth);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body.payable).toBe(true);
      const methods = res.body.methods as Record<string, unknown>[];
      expect(methods.map((m) => m.code)).toEqual([
        'airtel_money',
        'tnm_mpamba',
        'card',
        'bank_transfer',
      ]);
      expect(methods[0]).toMatchObject({
        flow: 'phone',
        amount: '1165.00',
        currency: 'MWK',
        exchange_rate: null,
        requires_payer_phone: true,
      });
      expect(methods.find((m) => m.code === 'bank_transfer')).toMatchObject({
        flow: 'bank',
        bank_details: { bank_name: 'Test Bank', account_number: '123' },
      });
    } finally {
      await clearSetting('payments.bank_details');
    }
  });

  it('404 for another client; 400 for a bad id', async () => {
    const { invoiceId } = await invoicedProject(client, serviceCode);
    expectError(
      await api.get(`/api/v1/invoices/${invoiceId}/payment-options`).set(stranger.auth),
      404,
      'NOT_FOUND',
    );
    expectError(
      await api.get('/api/v1/invoices/not-a-uuid/payment-options').set(client.auth),
      400,
      'VALIDATION_ERROR',
    );
  });
});

describe('payment expiry job', () => {
  it('expires an open payment past expires_at; the client is offered a retry', async () => {
    const { invoiceId } = await invoicedProject(client, serviceCode);
    const started = await payApi(client, invoiceId, { method: 'bank_transfer' }, newKey());
    expect(started.status, JSON.stringify(started.body)).toBe(201);
    await prisma.payments.update({
      where: { id: started.body.id as string },
      data: { expires_at: new Date(Date.now() - 60_000) },
    });

    const first = await expireStalePayments(new Date());
    expect(first.expired).toBeGreaterThanOrEqual(1);
    const again = await expireStalePayments(new Date());
    const row = await prisma.payments.findUniqueOrThrow({
      where: { id: started.body.id as string },
      select: { status: true },
    });
    expect(row.status).toBe('expired');
    // Running again changes nothing for this payment.
    expect(again.confirmed).toBe(0);

    const shown = await api.get(`/api/v1/payments/${started.body.id}`).set(client.auth);
    expect(shown.body.status).toBe('expired');
    expect(shown.body.next_action.type).toBe('retry');
  });

  it('confirms instead of expiring when the provider says it was paid', async () => {
    const { invoiceId } = await invoicedProject(client, serviceCode);
    const started = await payApi(
      client,
      invoiceId,
      { method: 'airtel_money', payer_phone: '0991234567' },
      newKey(),
    );
    expect(started.status, JSON.stringify(started.body)).toBe(201);
    setPaymentProviderForTests({
      ...simulatorProvider,
      getStatus: () =>
        Promise.resolve({ status: 'confirmed', failureReason: null, response: { test: true } }),
    });
    await prisma.payments.update({
      where: { id: started.body.id as string },
      data: { expires_at: new Date(Date.now() - 60_000) },
    });
    const result = await expireStalePayments(new Date());
    expect(result.confirmed).toBeGreaterThanOrEqual(1);
    const row = await prisma.payments.findUniqueOrThrow({
      where: { id: started.body.id as string },
      select: { status: true },
    });
    expect(row.status).toBe('confirmed');
  });
});

/* ------------------------------------------------------------------------- */
/* PayPal, against a mock of PayPal's API (no real call is ever made)         */
/* ------------------------------------------------------------------------- */

interface MockOrder {
  status: string;
  amount: string;
  customId: string;
  captureStatus?: string;
}

function paypalMock() {
  const orders = new Map<string, MockOrder>();
  const created: Record<string, unknown>[] = [];
  const state = { verify: 'SUCCESS', next: 0 };
  const json = (body: unknown, status = 200) =>
    Promise.resolve(
      new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
  const orderBody = (id: string, o: MockOrder) => ({
    id,
    status: o.status,
    purchase_units: [
      {
        custom_id: o.customId,
        payments: o.captureStatus
          ? {
              captures: [
                {
                  id: `CAP-${id}`,
                  status: o.captureStatus,
                  amount: { currency_code: 'USD', value: o.amount },
                },
              ],
            }
          : undefined,
      },
    ],
  });
  setPaypalFetchForTests((url, init) => {
    const path = new URL(url).pathname;
    expect(url.startsWith('https://api-m.sandbox.paypal.com/')).toBe(true);
    if (path === '/v1/oauth2/token') return json({ access_token: 'mock-token', expires_in: 3600 });
    if (path === '/v1/notifications/verify-webhook-signature') {
      return json({ verification_status: state.verify });
    }
    if (path === '/v2/checkout/orders' && init.method === 'POST') {
      const raw = typeof init.body === 'string' ? init.body : '{}';
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const body = parsed as {
        purchase_units: { custom_id: string; amount: { value: string; currency_code: string } }[];
      };
      created.push(parsed);
      state.next += 1;
      const id = `ORDER-${Date.now()}-${state.next}`;
      orders.set(id, {
        status: 'PAYER_ACTION_REQUIRED',
        amount: body.purchase_units[0].amount.value,
        customId: body.purchase_units[0].custom_id,
      });
      return json({
        id,
        status: 'PAYER_ACTION_REQUIRED',
        links: [{ rel: 'payer-action', href: `https://www.sandbox.paypal.com/checkoutnow?token=${id}` }],
      });
    }
    const capture = /^\/v2\/checkout\/orders\/([^/]+)\/capture$/.exec(path);
    if (capture) {
      const o = orders.get(decodeURIComponent(capture[1]));
      if (!o) return json({ name: 'RESOURCE_NOT_FOUND' }, 404);
      if (o.status === 'COMPLETED') {
        return json({ name: 'UNPROCESSABLE_ENTITY', details: [{ issue: 'ORDER_ALREADY_CAPTURED' }] }, 422);
      }
      o.status = 'COMPLETED';
      o.captureStatus ??= 'COMPLETED';
      return json(orderBody(decodeURIComponent(capture[1]), o), 201);
    }
    const get = /^\/v2\/checkout\/orders\/([^/]+)$/.exec(path);
    if (get) {
      const id = decodeURIComponent(get[1]);
      const o = orders.get(id);
      return o ? json(orderBody(id, o)) : json({ name: 'RESOURCE_NOT_FOUND' }, 404);
    }
    return json({ name: 'NOT_MOCKED' }, 500);
  });
  return { orders, created, state };
}

const WEBHOOK_URL = '/api/v1/webhooks/payments/paypal';
function paypalWebhook(event: object) {
  return api
    .post(WEBHOOK_URL)
    .set('Content-Type', 'application/json')
    .set('paypal-transmission-id', `T-${Date.now()}`)
    .set('paypal-transmission-time', new Date().toISOString())
    .set('paypal-transmission-sig', 'mock-signature')
    .set('paypal-cert-url', 'https://api.sandbox.paypal.com/v1/notifications/certs/CERT')
    .set('paypal-auth-algo', 'SHA256withRSA')
    .send(JSON.stringify(event));
}

describe('PayPal (mocked API)', () => {
  const savedSecret = env.PAYPAL_CLIENT_SECRET;
  let mock: ReturnType<typeof paypalMock>;

  beforeAll(async () => {
    expect(env.PAYMENT_PROVIDER_MODE).toBe('sandbox');
    env.PAYPAL_CLIENT_SECRET = 'test-only-secret';
    await setSetting('payments.paypal.client_id', 'test-client-id');
    await setSetting('payments.paypal.webhook_id', 'WH-TEST');
    await setSetting('payments.paypal.mode', 'sandbox');
    await setSetting('payments.methods', [
      'airtel_money',
      'tnm_mpamba',
      'card',
      'bank_transfer',
      'paypal',
    ]);
  });
  afterEach(() => {
    setPaypalFetchForTests(null);
  });
  afterAll(async () => {
    env.PAYPAL_CLIENT_SECRET = savedSecret;
    for (const key of [
      'payments.paypal.client_id',
      'payments.paypal.webhook_id',
      'payments.paypal.mode',
      'payments.methods',
    ]) {
      await clearSetting(key);
    }
  });

  it('is hidden for MWK invoices and offered for USD ones', async () => {
    mock = paypalMock();
    const mwk = await invoicedProject(client, serviceCode);
    const usd = await usdInvoice(client);

    const mwkOptions = await api.get(`/api/v1/invoices/${mwk.invoiceId}/payment-options`).set(client.auth);
    expect((mwkOptions.body.methods as { code: string }[]).map((m) => m.code)).not.toContain('paypal');
    const usdOptions = await api.get(`/api/v1/invoices/${usd.invoiceId}/payment-options`).set(client.auth);
    expect((usdOptions.body.methods as { code: string }[]).find((m) => m.code === 'paypal')).toMatchObject({
      flow: 'redirect',
      amount: '23.30',
      currency: 'USD',
      invoice_currency: 'USD',
      exchange_rate: null,
    });

    const publicMwk = await api.get('/api/v1/public/payment-methods?currency=MWK');
    expect((publicMwk.body.results as { code: string }[]).map((m) => m.code)).not.toContain('paypal');
    const publicUsd = await api.get('/api/v1/public/payment-methods?currency=USD');
    expect((publicUsd.body.results as { code: string }[]).find((m) => m.code === 'paypal')).toMatchObject({
      currency: 'USD',
      flow: 'redirect',
    });

    expectError(
      await payApi(client, mwk.invoiceId, { method: 'paypal' }, newKey()),
      422,
      'METHOD_NOT_AVAILABLE',
    );
    expect(mock.created).toHaveLength(0);
  });

  it('approve: redirect to PayPal, capture on return, payment and invoice confirmed in USD', async () => {
    mock = paypalMock();
    const { invoiceId } = await usdInvoice(client);
    const res = await payApi(client, invoiceId, { method: 'paypal' }, newKey());
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toMatchObject({
      status: 'pending',
      provider: 'paypal',
      amount: '23.30',
      currency: 'USD',
      invoice_amount: '23.30',
      invoice_currency: 'USD',
      exchange_rate: null,
    });
    expect(res.body.next_action).toMatchObject({
      type: 'redirect',
      url: expect.stringMatching(/^https:\/\/www\.sandbox\.paypal\.com\/checkoutnow\?token=ORDER-/),
    });
    const sent = mock.created[0] as {
      payment_source: { paypal: { experience_context: { return_url: string; cancel_url: string } } };
    };
    expect(sent.payment_source.paypal.experience_context.return_url).toBe(
      `${env.APP_URL.replace(/\/+$/, '')}/invoices/${invoiceId}/pay/return?payment=${res.body.id}`,
    );

    // Not approved yet: still pending.
    const waiting = await api.get(`/api/v1/payments/${res.body.id}`).set(client.auth);
    expect(waiting.body.status).toBe('pending');

    // The payer approves at PayPal and comes back: the poll captures server-side.
    mock.orders.get(res.body.provider_reference as string)!.status = 'APPROVED';
    resetStatusChecksForTests();
    const done = await api.get(`/api/v1/payments/${res.body.id}`).set(client.auth);
    expect(done.body.status).toBe('confirmed');
    const invoice = await prisma.invoices.findUniqueOrThrow({
      where: { id: invoiceId },
      select: { status: true },
    });
    expect(invoice.status).toBe('paid');
  });

  it('cancel: a voided order is cancelled and can be retried', async () => {
    mock = paypalMock();
    const { invoiceId } = await usdInvoice(client);
    const res = await payApi(client, invoiceId, { method: 'paypal' }, newKey());
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    mock.orders.get(res.body.provider_reference as string)!.status = 'VOIDED';
    const shown = await api.get(`/api/v1/payments/${res.body.id}`).set(client.auth);
    expect(shown.body.status).toBe('cancelled');
    expect(shown.body.next_action.type).toBe('retry');
  });

  it('fail: a declined capture fails the payment and leaves the invoice unpaid', async () => {
    mock = paypalMock();
    const { invoiceId } = await usdInvoice(client);
    const res = await payApi(client, invoiceId, { method: 'paypal' }, newKey());
    const order = mock.orders.get(res.body.provider_reference as string)!;
    order.status = 'APPROVED';
    order.captureStatus = 'DECLINED';
    const shown = await api.get(`/api/v1/payments/${res.body.id}`).set(client.auth);
    expect(shown.body.status).toBe('failed');
    const invoice = await prisma.invoices.findUniqueOrThrow({
      where: { id: invoiceId },
      select: { status: true },
    });
    expect(invoice.status).not.toBe('paid');
  });

  it('webhook: verified with PayPal, captures once, a replay is a duplicate, a bad signature 401', async () => {
    mock = paypalMock();
    const { invoiceId } = await usdInvoice(client);
    const res = await payApi(client, invoiceId, { method: 'paypal' }, newKey());
    const orderId = res.body.provider_reference as string;
    mock.orders.get(orderId)!.status = 'APPROVED';
    const event = {
      id: `WH-${orderId}`,
      event_type: 'CHECKOUT.ORDER.APPROVED',
      resource_type: 'checkout-order',
      resource: {
        id: orderId,
        status: 'APPROVED',
        purchase_units: [{ custom_id: res.body.reference }],
      },
    };

    mock.state.verify = 'FAILURE';
    expectError(await paypalWebhook(event), 401, 'WEBHOOK_SIGNATURE_INVALID');
    mock.state.verify = 'SUCCESS';

    const first = await paypalWebhook(event);
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body.outcome).toBe('processed');
    const replay = await paypalWebhook(event);
    expect(replay.status).toBe(200);
    expect(replay.body.outcome).toBe('duplicate');

    const row = await prisma.payments.findUniqueOrThrow({
      where: { id: res.body.id as string },
      select: { status: true, amount: true, currency: true },
    });
    expect(row.status).toBe('confirmed');
    expect(row.currency).toBe('USD');
    expect(row.amount.toFixed(2)).toBe('23.30');
  });
});
