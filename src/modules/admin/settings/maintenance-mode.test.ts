import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { adminGet, adminPost } from '../../../../tests/helpers/admin.js';
import { expectError, login, PASSWORD } from '../../../../tests/helpers/auth.js';
import { invoicedProject, newKey, payApi } from '../../../../tests/helpers/billing.js';
import { newClient, pricedService, type Client } from '../../../../tests/helpers/projects.js';
import {
  auditCount,
  createUserWithRoles,
  type SignedInUser,
} from '../../../../tests/helpers/staff.js';
import { app } from '../../../app.js';
import { env } from '../../../config/env.js';
import { signSimulatorWebhook } from '../../../lib/payments/simulator-webhook.js';
import { prisma } from '../../../lib/prisma.js';
import { maintenanceModeService } from '../../../services/maintenance-mode.service.js';
import { notificationsSettled } from '../../../services/notification.service.js';

const api = request(app);
let superAdmin: SignedInUser;
let admin: SignedInUser;
let moderator: SignedInUser;
let linguist: SignedInUser;
let client: Client;

/** Every test leaves maintenance off, even when it fails: the test database is shared. */
async function forceOff() {
  await prisma.settings.updateMany({
    where: { setting_key: 'maintenance.enabled' },
    data: { value: false },
  });
  await prisma.settings.updateMany({
    where: { setting_key: 'maintenance.allow_admin_sign_in' },
    data: { value: true },
  });
  maintenanceModeService.clearCache();
}

beforeAll(async () => {
  await forceOff();
  [superAdmin, admin, moderator, linguist, client] = await Promise.all([
    createUserWithRoles(['super_admin']),
    createUserWithRoles(['admin']),
    createUserWithRoles(['moderator']),
    createUserWithRoles(['linguist'], 'linguist'),
    newClient(),
  ]);
});
afterEach(forceOff);
afterAll(async () => {
  await forceOff();
  await notificationsSettled();
  await prisma.$disconnect();
});

const switchMode = (body: object, by: SignedInUser = superAdmin) =>
  adminPost(by, '/maintenance-mode', body);

function expectMaintenance(res: request.Response, retryAfter?: number) {
  const error = expectError(res, 503, 'MAINTENANCE_MODE');
  expect(res.headers['cache-control']).toBe('no-store');
  const header = Number(res.headers['retry-after']);
  if (retryAfter === undefined) expect(header).toBeGreaterThan(0);
  else expect(Math.abs(header - retryAfter)).toBeLessThan(30);
  return error;
}

describe('POST /admin/maintenance-mode', () => {
  it('switches on with a message; audited with who and when; off restores access at once', async () => {
    const endsAt = new Date(Date.now() + 3_600_000).toISOString();
    const on = await switchMode({
      enabled: true,
      message: { en: 'Back soon', ny: 'Tibwerera posachedwa' },
      ends_at: endsAt,
      allow_admin_sign_in: true,
    });
    expect(on.status, JSON.stringify(on.body)).toBe(200);
    expect(on.body).toMatchObject({
      enabled: true,
      message: { en: 'Back soon', ny: 'Tibwerera posachedwa' },
      ends_at: endsAt,
      allow_admin_sign_in: true,
      updated_by: { id: superAdmin.id },
      switched_by: { id: superAdmin.id },
      switched_at: expect.any(String),
    });

    const row = await prisma.settings.findUniqueOrThrow({
      where: { setting_key: 'maintenance.enabled' },
      select: { id: true, updated_by: true },
    });
    expect(row.updated_by).toBe(superAdmin.id);
    expect(await auditCount(row.id, 'maintenance.enable')).toBeGreaterThanOrEqual(1);

    // Clients get 503 with Retry-After from ends_at and the message in their language.
    const blocked = expectMaintenance(
      await api.get('/api/v1/me').set(client.auth).set('Accept-Language', 'ny'),
      3600,
    );
    expect(blocked.details).toEqual({ message: 'Tibwerera posachedwa', ends_at: endsAt });

    const off = await switchMode({ enabled: false });
    expect(off.status).toBe(200);
    expect(off.body.enabled).toBe(false);
    expect(await auditCount(row.id, 'maintenance.disable')).toBeGreaterThanOrEqual(1);
    expect((await api.get('/api/v1/me').set(client.auth)).status).toBe(200);
  });

  it('needs settings:edit; refuses bad input and the settings route', async () => {
    expectError(await switchMode({ enabled: true }, admin), 403, 'PERMISSION_DENIED');
    expectError(
      await api.post('/api/v1/admin/maintenance-mode').set(client.auth).send({ enabled: true }),
      403,
      'PERMISSION_DENIED',
    );
    expectError(await switchMode({}), 400, 'VALIDATION_ERROR');
    expectError(await switchMode({ enabled: true, reason: 'x' }), 400, 'VALIDATION_ERROR');
    expectError(
      await switchMode({ enabled: true, ends_at: new Date(Date.now() - 60_000).toISOString() }),
      400,
      'VALIDATION_ERROR',
    );
    expectError(
      await switchMode({ enabled: true, message: { en: 'x'.repeat(1001) } }),
      400,
      'VALIDATION_ERROR',
    );
    // The generic settings route cannot switch it (no audit trail of its own, no cache clear).
    const put = await api
      .put('/api/v1/admin/settings/maintenance.enabled')
      .set(superAdmin.auth)
      .send({ value: true });
    expectError(put, 422, 'SETTING_NOT_ALLOWED');
    expect((await maintenanceModeService.publicStatus()).enabled).toBe(false);
  });
});

describe('while maintenance is on', () => {
  it('blocks anonymous, client, linguist and other staff calls with 503 and Retry-After', async () => {
    expect((await switchMode({ enabled: true, ends_at: null })).status).toBe(200);
    expectMaintenance(await api.get('/api/v1/public/services'), 300);
    expectMaintenance(await api.get('/api/v1/projects').set(client.auth), 300);
    expectMaintenance(await api.get('/api/v1/work/tasks').set(linguist.auth));
    expectMaintenance(await api.get('/api/v1/admin/enquiries').set(moderator.auth));
    expectMaintenance(await api.post('/api/v1/auth/register').send({}));
    // A bad token is still 401, so the app knows to refresh rather than show maintenance.
    expectError(
      await api.get('/api/v1/me').set('Authorization', 'Bearer not-a-token'),
      401,
      'UNAUTHORIZED',
    );
  });

  it('lets admins and super admins work; health, status, config and refresh stay open', async () => {
    expect((await switchMode({ enabled: true })).status).toBe(200);
    expect((await adminGet(admin, '/enquiries')).status).toBe(200);
    expect((await adminGet(superAdmin, '/settings')).status).toBe(200);
    expect((await api.get('/health')).status).toBe(200);
    expect((await api.get('/api/v1/public/config')).status).toBe(200);

    const status = await api.get('/api/v1/public/maintenance');
    expect(status.status).toBe(200);
    expect(status.headers['cache-control']).toBe('no-store');
    expect(Object.keys(status.body).sort()).toEqual(
      ['allow_admin_sign_in', 'enabled', 'ends_at', 'message', 'updated_at'].sort(),
    );
    expect(status.body.enabled).toBe(true);

    // Sign-in: staff allowed in get a session; a client with the right password gets 503.
    expect((await login({ email: admin.email })).status).toBe(200);
    expectMaintenance(await login({ email: client.email }));
    expectError(
      await login({ email: client.email }, `${PASSWORD}-wrong`),
      401,
      'INVALID_CREDENTIALS',
    );

    // Refresh stays open (an expired access token must not lock anyone out).
    const signedIn = await login({ email: admin.email });
    const refreshed = await api
      .post('/api/v1/auth/refresh')
      .send({ refresh_token: signedIn.body.refresh_token });
    expect(refreshed.status).toBe(200);
  });

  it('allow_admin_sign_in false: only super admins', async () => {
    expect((await switchMode({ enabled: true, allow_admin_sign_in: false })).status).toBe(200);
    expectMaintenance(await adminGet(admin, '/enquiries'));
    expectMaintenance(await login({ email: admin.email }));
    expect((await adminGet(superAdmin, '/enquiries')).status).toBe(200);
    expect((await login({ email: superAdmin.email })).status).toBe(200);
    // Back to the default for the other tests.
    expect((await switchMode({ enabled: false, allow_admin_sign_in: true })).status).toBe(200);
  });

  it('payment webhooks are still received and processed', async () => {
    const { invoiceId } = await invoicedProject(client, (await pricedService()).code);
    const start = await payApi(
      client,
      invoiceId,
      { method: 'airtel_money', payer_phone: '0991234567' },
      newKey(),
    );
    expect(start.status, JSON.stringify(start.body)).toBe(201);
    const payment = await prisma.payments.findUniqueOrThrow({ where: { id: start.body.id } });

    expect((await switchMode({ enabled: true })).status).toBe(200);
    const event = {
      event_id: `evt_${randomUUID()}`,
      type: 'payment.updated',
      data: {
        reference: payment.reference,
        provider_reference: payment.provider_reference,
        status: 'confirmed',
        amount: payment.amount.toFixed(2),
        currency: payment.currency,
      },
    };
    const raw = JSON.stringify(event);
    const res = await api
      .post('/api/v1/webhooks/payments/simulator')
      .set('Content-Type', 'application/json')
      .set(
        'X-Simulator-Signature',
        signSimulatorWebhook(raw, env.PAYMENT_SIMULATOR_WEBHOOK_SECRET!),
      )
      .send(raw);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.outcome).toBe('processed');
    const after = await prisma.payments.findUniqueOrThrow({ where: { id: payment.id } });
    expect(after.status).toBe('confirmed');
  });
});

describe('GET /public/maintenance', () => {
  it('off by default: enabled false, never cached, no staff names', async () => {
    const res = await api.get('/api/v1/public/maintenance');
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body.enabled).toBe(false);
    expect(JSON.stringify(res.body)).not.toContain(superAdmin.id);
  });
});
