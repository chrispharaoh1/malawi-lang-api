import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { staffWith } from '../../../tests/helpers/admin.js';
import { expectError } from '../../../tests/helpers/auth.js';
import { invoicedProject, newKey, payApi } from '../../../tests/helpers/billing.js';
import { newClient, pricedService, type Client } from '../../../tests/helpers/projects.js';
import { app } from '../../app.js';
import { env } from '../../config/env.js';
import { logger } from '../../lib/logger.js';
import { signSimulatorWebhook } from '../../lib/payments/simulator-webhook.js';
import { prisma } from '../../lib/prisma.js';
import { notificationsSettled } from '../../services/notification.service.js';

const api = request(app);
const SECRET = env.PAYMENT_SIMULATOR_WEBHOOK_SECRET!;
const URL = '/api/v1/webhooks/payments/simulator';
let owner: Client;
let serviceCode: string;

beforeAll(async () => {
  owner = await newClient();
  serviceCode = (await pricedService()).code;
});
afterEach(() => {
  vi.restoreAllMocks();
});
afterAll(async () => {
  await notificationsSettled();
  await prisma.$disconnect();
});

/** A pending simulator payment (Airtel Money in sandbox mode) and its invoice. */
async function pendingPayment() {
  const { invoiceId } = await invoicedProject(owner, serviceCode);
  const start = await payApi(
    owner,
    invoiceId,
    { method: 'airtel_money', payer_phone: '0991234567' },
    newKey(),
  );
  expect(start.status, JSON.stringify(start.body)).toBe(201);
  const payment = await prisma.payments.findUniqueOrThrow({ where: { id: start.body.id } });
  expect(payment.provider).toBe('simulator');
  return { invoiceId, payment };
}

type Payment = Awaited<ReturnType<typeof pendingPayment>>['payment'];
const eventFor = (payment: Payment, data: Record<string, unknown> = {}) => ({
  event_id: `evt_${randomUUID()}`,
  type: 'payment.updated',
  data: {
    reference: payment.reference,
    provider_reference: payment.provider_reference,
    status: 'confirmed',
    amount: payment.amount.toFixed(2),
    currency: payment.currency,
    payer_phone: '+265991234567',
    ...data,
  },
});
function send(body: object | string, options: { signature?: string | null; at?: Date } = {}) {
  const raw = typeof body === 'string' ? body : JSON.stringify(body);
  const req = api.post(URL).set('Content-Type', 'application/json');
  const signature =
    options.signature === undefined
      ? signSimulatorWebhook(raw, SECRET, options.at)
      : options.signature;
  if (signature !== null) req.set('X-Simulator-Signature', signature);
  return req.send(raw);
}
const eventRow = (eventId: string) =>
  prisma.webhook_events.findFirstOrThrow({ where: { provider: 'simulator', event_id: eventId } });

describe('POST /webhooks/payments/{provider}', () => {
  it('a signed confirmation confirms the payment and pays the invoice, like the poll', async () => {
    const { invoiceId, payment } = await pendingPayment();
    const event = eventFor(payment);
    const res = await send(event);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({ received: true, event_id: event.event_id, outcome: 'processed' });
    expect(res.headers['cache-control']).toBe('no-store');
    const after = await prisma.payments.findUniqueOrThrow({ where: { id: payment.id } });
    expect(after.status).toBe('confirmed');
    expect(after.confirmed_at).not.toBeNull();
    const invoice = await prisma.invoices.findUniqueOrThrow({ where: { id: invoiceId } });
    expect(invoice.status).toBe('paid');
    expect(invoice.amount_paid.equals(payment.amount)).toBe(true);
    const row = await eventRow(event.event_id);
    expect(row.status).toBe('processed');
    // Stored with the phone number masked.
    expect(JSON.stringify(row.payload)).not.toContain('991234567');

    // A later, different event for a final payment changes nothing but is still accepted.
    const late = await send(eventFor(payment, { status: 'failed', failure_reason: 'late' }));
    expect(late.body.outcome).toBe('processed');
    expect((await prisma.payments.findUniqueOrThrow({ where: { id: payment.id } })).status).toBe(
      'confirmed',
    );
  });

  it('a failure event fails the payment', async () => {
    const { payment } = await pendingPayment();
    const res = await send(
      eventFor(payment, { status: 'failed', failure_reason: 'Declined by payer' }),
    );
    expect(res.body.outcome).toBe('processed');
    const after = await prisma.payments.findUniqueOrThrow({ where: { id: payment.id } });
    expect(after).toMatchObject({ status: 'failed', failure_reason: 'Declined by payer' });
  });

  it('missing, invalid or tampered signatures answer 401 and are logged without the body', async () => {
    const { payment } = await pendingPayment();
    const warn = vi.spyOn(logger, 'warn');
    const event = eventFor(payment);
    expectError(await send(event, { signature: null }), 401, 'WEBHOOK_SIGNATURE_MISSING');
    expectError(await send(event, { signature: 'garbage' }), 401, 'WEBHOOK_SIGNATURE_INVALID');
    const wrongKey = signSimulatorWebhook(
      JSON.stringify(event),
      'another-secret-of-more-than-32-characters',
    );
    expectError(await send(event, { signature: wrongKey }), 401, 'WEBHOOK_SIGNATURE_INVALID');
    // Signed for one body, sent with another (amount changed).
    const signed = signSimulatorWebhook(JSON.stringify(event), SECRET);
    const tampered = { ...event, data: { ...event.data, amount: '1.00' } };
    expectError(await send(tampered, { signature: signed }), 401, 'WEBHOOK_SIGNATURE_INVALID');

    // Our own log lines (request logging by pino-http is checked by its redaction test).
    const ours = warn.mock.calls.filter(
      ([first]) => typeof (first as { event?: unknown } | undefined)?.event === 'string',
    );
    expect(ours).toHaveLength(4);
    const logged = JSON.stringify(ours);
    expect(logged).toContain('webhook.rejected');
    expect(logged).not.toContain(payment.reference);
    expect(logged).not.toContain(event.event_id);
    expect((await prisma.payments.findUniqueOrThrow({ where: { id: payment.id } })).status).toBe(
      'pending',
    );
    expect(await prisma.webhook_events.count({ where: { event_id: event.event_id } })).toBe(0);
  });

  it('refuses replays: old timestamps, and a repeated event id does nothing', async () => {
    const { payment } = await pendingPayment();
    const old = eventFor(payment);
    const sixMinutesAgo = new Date(Date.now() - 6 * 60_000);
    expectError(await send(old, { at: sixMinutesAgo }), 401, 'WEBHOOK_TIMESTAMP_EXPIRED');
    expectError(
      await send(old, { at: new Date(Date.now() + 6 * 60_000) }),
      401,
      'WEBHOOK_TIMESTAMP_EXPIRED',
    );
    expect((await prisma.payments.findUniqueOrThrow({ where: { id: payment.id } })).status).toBe(
      'pending',
    );

    const event = eventFor(payment);
    const [a, b] = await Promise.all([send(event), send(event)]);
    expect([a.body.outcome, b.body.outcome].sort()).toEqual(['duplicate', 'processed']);
    expect((await send(event)).body.outcome).toBe('duplicate');
    expect(await prisma.webhook_events.count({ where: { event_id: event.event_id } })).toBe(1);
    const history = await prisma.payments.findUniqueOrThrow({ where: { id: payment.id } });
    expect(history.status).toBe('confirmed');
    const invoice = await prisma.invoices.findUniqueOrThrow({
      where: {
        id: (await prisma.payments.findUniqueOrThrow({ where: { id: payment.id } })).invoice_id,
      },
    });
    expect(invoice.amount_paid.equals(payment.amount)).toBe(true); // counted once
  });

  it('an amount or currency mismatch never confirms, and alerts finance staff', async () => {
    const finance = await staffWith(['finance:confirm_payment']);
    const { payment } = await pendingPayment();
    for (const data of [
      { amount: payment.amount.minus(1).toFixed(2) },
      { currency: payment.currency === 'MWK' ? 'USD' : 'MWK' },
      { amount: undefined },
    ]) {
      const event = eventFor(payment, data);
      const res = await send(event);
      expect(res.status).toBe(200);
      expect(res.body.outcome).toBe('amount_mismatch');
      expect((await eventRow(event.event_id)).status).toBe('failed');
    }
    expect((await prisma.payments.findUniqueOrThrow({ where: { id: payment.id } })).status).toBe(
      'pending',
    );
    await notificationsSettled();
    const alerts = await prisma.notifications.count({
      where: { user_id: finance.id, event_type: 'payment_amount_mismatch', entity_id: payment.id },
    });
    expect(alerts).toBe(3);
    expect(
      await prisma.audit_logs.count({
        where: { entity_id: payment.id, action: 'payment.webhook_amount_mismatch' },
      }),
    ).toBe(3);
  });

  it('unknown payment references are accepted and ignored; malformed bodies are 400', async () => {
    const event = {
      event_id: `evt_${randomUUID()}`,
      data: { reference: 'PAY-NOPE', status: 'confirmed', amount: '10.00', currency: 'MWK' },
    };
    const res = await send(event);
    expect(res.status).toBe(200);
    expect(res.body.outcome).toBe('ignored');
    expect((await eventRow(event.event_id)).status).toBe('ignored');

    // Signed, but not a valid event.
    expectError(await send('not json'), 400, 'VALIDATION_ERROR');
    expectError(
      await send({ event_id: 'x', data: { status: 'confirmed' } }),
      400,
      'VALIDATION_ERROR',
    );
    expectError(
      await send({ data: { reference: 'PAY-1', status: 'paid' } }),
      400,
      'VALIDATION_ERROR',
    );
  });

  it('unknown or not-yet-available providers are 404; bodies over 64 KB are 413', async () => {
    for (const provider of ['nope', 'airtel_money', 'tnm_mpamba', 'card']) {
      expectError(
        await api.post(`/api/v1/webhooks/payments/${provider}`).send({}),
        404,
        'NOT_FOUND',
      );
    }
    expectError(
      await api.post('/api/v1/webhooks/payments/Bad-Name!').send({}),
      400,
      'VALIDATION_ERROR',
    );
    const big = JSON.stringify({ event_id: 'big', pad: 'x'.repeat(70 * 1024) });
    expectError(await send(big), 413, 'PAYLOAD_TOO_LARGE');
  });
});
