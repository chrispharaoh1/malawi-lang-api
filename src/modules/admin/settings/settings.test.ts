import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { adminGet, adminPost, staffWith } from '../../../../tests/helpers/admin.js';
import { expectError, PASSWORD } from '../../../../tests/helpers/auth.js';
import { newClient, type Client } from '../../../../tests/helpers/projects.js';
import { createUserWithRoles, type SignedInUser } from '../../../../tests/helpers/staff.js';
import { seedNotificationTemplates } from '../../../../prisma/notification-templates.js';
import { app } from '../../../app.js';
import { SETTINGS_REGISTRY } from '../../../config/settings-registry.js';
import { env } from '../../../config/env.js';
import { setMailerForTests, type MailMessage } from '../../../lib/mailer.js';
import { prisma } from '../../../lib/prisma.js';
import { setSmsProviderForTests, type SmsMessage } from '../../../lib/sms.js';
import { notificationsSettled } from '../../../services/notification.service.js';
import { settingsService } from '../../../services/settings.service.js';

const api = request(app);
// The bank details alert goes to every active super admin in the shared test database.
vi.setConfig({ testTimeout: 30_000 });

const TOUCHED = ['deliverables.auto_complete_days', 'payments.bank_details'];
let saved: { setting_key: string; value: unknown; category: string }[] = [];
let editor: SignedInUser;
let viewer: SignedInUser;
let client: Client;

beforeAll(async () => {
  // The alert email needs its template (a fresh test database has none).
  await seedNotificationTemplates(prisma);
  saved = await prisma.settings.findMany({
    where: { setting_key: { in: TOUCHED } },
    select: { setting_key: true, value: true, category: true },
  });
  [editor, viewer, client] = await Promise.all([
    staffWith(['settings:view', 'settings:edit', 'audit:view']),
    staffWith(['settings:view']),
    newClient(),
  ]);
});
afterEach(() => {
  setMailerForTests(null);
  setSmsProviderForTests(null);
});
afterAll(async () => {
  await notificationsSettled();
  // Put back the values other test files rely on.
  await prisma.settings.deleteMany({ where: { setting_key: { in: TOUCHED } } });
  for (const row of saved) {
    await prisma.settings.create({
      data: { setting_key: row.setting_key, value: row.value as object, category: row.category },
    });
  }
  settingsService.clearCache();
  await prisma.$disconnect();
});

const put = (user: { auth: Record<string, string> }, path: string, body: object) =>
  api.put(`/api/v1/admin${path}`).set(user.auth).send(body);

async function lastAudit(action: string, entityId: string) {
  return prisma.audit_logs.findFirstOrThrow({
    where: { action, entity_id: entityId },
    orderBy: { id: 'desc' },
    select: { before_data: true, after_data: true, actor_id: true },
  });
}

describe('settings', () => {
  it('lists every registered key by group; needs settings:view, and settings:edit to change', async () => {
    expectError(await api.get('/api/v1/admin/settings').set(client.auth), 403, 'PERMISSION_DENIED');
    expectError(
      await adminGet(await staffWith(['audit:view']), '/settings'),
      403,
      'PERMISSION_DENIED',
    );
    const res = await adminGet(viewer, '/settings');
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const keys = (res.body.groups as { settings: { key: string }[] }[]).flatMap((g) =>
      g.settings.map((s) => s.key),
    );
    for (const d of SETTINGS_REGISTRY.filter((d) => !d.perService)) expect(keys).toContain(d.key);
    for (const key of [
      'files.retention_source_days',
      'files.retention_deliverable_days',
      'revisions.free_window_days',
    ]) {
      expect(keys).toContain(key);
    }
    expect((res.body.patterns as { key: string }[]).map((p) => p.key)).toEqual([
      'tasks.pipeline.<service_code>',
      'pay.default_rate.<service_code>',
      'pay.task_rates.<service_code>',
    ]);
    expect(keys.some((k) => k.startsWith('integrations.'))).toBe(false);
    expectError(
      await put(viewer, '/settings/quotes.valid_days', { value: 10 }),
      403,
      'PERMISSION_DENIED',
    );
  });

  it('refuses unknown keys and values that do not fit the key', async () => {
    expectError(await put(editor, '/settings/made.up', { value: 1 }), 400, 'UNKNOWN_SETTING');
    expectError(
      await put(editor, '/settings/integrations.email', { value: {} }),
      400,
      'UNKNOWN_SETTING',
    );
    expectError(await put(editor, '/settings/Bad Key', { value: 1 }), 400, 'VALIDATION_ERROR');
    const bad: [string, unknown][] = [
      ['deliverables.auto_complete_days', 0],
      ['deliverables.auto_complete_days', 1.5],
      ['deliverables.auto_complete_days', '14'],
      ['finance.approval_threshold_minor', { EUR: 100 }],
      ['finance.approval_threshold_minor', { MWK: -1 }],
      ['finance.approval_threshold_minor', { MWK: 10.5 }],
      ['currency.default', 'EUR'],
      ['contact.email', 'not-an-email'],
      ['payments.bank_details', {}],
      ['tasks.pipeline.transcription', [{ task_type: 'dance' }]],
      ['tasks.pipeline.transcription', []],
      ['pay.default_rate.transcription', '1.23456'],
    ];
    for (const [key, value] of bad) {
      const res = await put(editor, `/settings/${key}`, { value, current_password: PASSWORD });
      expect(res.status, `${key} ${JSON.stringify(value)}: ${JSON.stringify(res.body)}`).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    }
    expectError(await put(editor, '/settings/quotes.valid_days', {}), 400, 'VALIDATION_ERROR');
    expectError(
      await put(editor, '/settings/quotes.valid_days', { value: null }),
      400,
      'VALIDATION_ERROR',
    );
    expectError(
      await put(editor, '/settings/quotes.valid_days', { value: 5, extra: 1 }),
      400,
      'VALIDATION_ERROR',
    );
    expectError(
      await put(editor, '/settings/tasks.pipeline.no_such_service', {
        value: [{ task_type: 'transcribe' }],
      }),
      422,
      'UNKNOWN_SERVICE',
    );
  });

  it('a change is audited and the very next read sees it (cache cleared)', async () => {
    const before = await settingsService.deliverableAutoCompleteDays(); // fills the cache
    const next = before === 21 ? 22 : 21;
    const res = await put(editor, '/settings/deliverables.auto_complete_days', { value: next });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({
      key: 'deliverables.auto_complete_days',
      value: next,
      is_set: true,
      updated_by: { id: editor.id },
    });
    expect(await settingsService.deliverableAutoCompleteDays()).toBe(next);
    const row = await prisma.settings.findUniqueOrThrow({
      where: { setting_key: 'deliverables.auto_complete_days' },
    });
    const audit = await lastAudit('setting.update', row.id);
    expect(audit.actor_id).toBe(editor.id);
    expect(audit.after_data).toEqual({ key: 'deliverables.auto_complete_days', value: next });
    expect(audit.before_data).toMatchObject({ key: 'deliverables.auto_complete_days' });
    // Visible through the audit log API filtered by the setting.
    const logs = await adminGet(
      editor,
      `/audit-logs?action=setting.update&entity_type=setting&entity_id=${row.id}`,
    );
    expect(logs.body.results[0]).toMatchObject({
      action: 'setting.update',
      actor: { id: editor.id },
    });
  });

  it('bank details: password required, full values audited and shown, every super admin told', async () => {
    const superAdmin = await createUserWithRoles(['super_admin']);
    const value = {
      bank: 'National Bank of Malawi',
      account_name: 'MLS Ltd',
      account_number: '1001234567',
    };
    expectError(
      await put(editor, '/settings/payments.bank_details', { value }),
      403,
      'REAUTH_REQUIRED',
    );
    expectError(
      await put(editor, '/settings/payments.bank_details', {
        value,
        current_password: 'wrong-password',
      }),
      403,
      'REAUTH_REQUIRED',
    );
    const first = await put(editor, '/settings/payments.bank_details', {
      value,
      current_password: PASSWORD,
    });
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    const changed = { ...value, account_number: '2009876543' };
    const res = await put(editor, '/settings/payments.bank_details', {
      value: changed,
      current_password: PASSWORD,
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      value: changed,
      sensitive: false,
      requires_reauth: true,
      alerts_super_admins: true,
    });
    const listed = await adminGet(viewer, '/settings');
    const entry = (listed.body.groups as { settings: { key: string; value: unknown }[] }[])
      .flatMap((g) => g.settings)
      .find((s) => s.key === 'payments.bank_details');
    expect(entry?.value).toEqual(changed);
    expect(await settingsService.bankDetails()).toEqual(changed);

    const row = await prisma.settings.findUniqueOrThrow({
      where: { setting_key: 'payments.bank_details' },
    });
    const audit = await lastAudit('setting.update', row.id);
    expect(audit.before_data).toMatchObject({ value });
    expect(audit.after_data).toMatchObject({ value: changed });
    expect(JSON.stringify(audit)).not.toContain(PASSWORD);

    await notificationsSettled();
    const alerts = await prisma.notifications.findMany({
      where: { user_id: superAdmin.id, event_type: 'critical_setting_changed' },
      select: { id: true, title: true, data: true },
    });
    expect(alerts).toHaveLength(2);
    expect(JSON.stringify(alerts)).not.toContain('2009876543');
    expect(
      await prisma.notification_deliveries.count({
        where: { notification_id: { in: alerts.map((a) => a.id) }, channel: 'email' },
      }),
    ).toBe(2);
    expect(
      await prisma.notifications.count({
        where: { user_id: editor.id, event_type: 'critical_setting_changed' },
      }),
    ).toBe(0); // the editor is not a super admin
  });
});

describe('integrations', () => {
  const secrets = () =>
    [
      env.STORAGE_SIGNING_SECRET,
      env.SMTP_PASSWORD,
      env.S3_SECRET_KEY,
      env.SMS_API_KEY,
      env.WHATSAPP_ACCESS_TOKEN,
    ].filter((v): v is string => Boolean(v));

  it('lists the five providers with variable names only, never secret values', async () => {
    expectError(
      await api.get('/api/v1/admin/integrations').set(client.auth),
      403,
      'PERMISSION_DENIED',
    );
    const res = await adminGet(viewer, '/integrations');
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect((res.body.results as { provider: string }[]).map((r) => r.provider)).toEqual([
      'payment',
      'sms',
      'whatsapp',
      'email',
      'storage',
    ]);
    expect(secrets().length).toBeGreaterThan(0);
    for (const secret of secrets()) expect(JSON.stringify(res.body)).not.toContain(secret);
    const storage = (
      res.body.results as { provider: string; environment: { variables: object[] } }[]
    ).find((r) => r.provider === 'storage')!;
    expect(storage.environment.variables).toContainEqual({
      name: 'STORAGE_SIGNING_SECRET',
      secret: true,
      set: true,
    });
    expectError(
      await put(viewer, '/integrations/email', { enabled: true }),
      403,
      'PERMISSION_DENIED',
    );
  });

  it('stores only non-secret config; live needs a super admin, the password and a configured provider', async () => {
    const ok = await put(editor, '/integrations/email', {
      enabled: true,
      mode: 'sandbox',
      config: { reply_to: 'Help@Example.test' },
    });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body).toMatchObject({
      provider: 'email',
      enabled: true,
      mode: 'sandbox',
      config: { reply_to: 'help@example.test' },
    });
    for (const config of [{ api_key: 'abc' }, { smtp_password: 'x' }, { from_name: '' }]) {
      expectError(await put(editor, '/integrations/email', { config }), 400, 'VALIDATION_ERROR');
    }
    expectError(await put(editor, '/integrations/fax', { enabled: true }), 400, 'VALIDATION_ERROR');
    expectError(await put(editor, '/integrations/email', {}), 400, 'VALIDATION_ERROR');

    expectError(await put(editor, '/integrations/email', { mode: 'live' }), 403, 'REAUTH_REQUIRED');
    expectError(
      await put(editor, '/integrations/email', { mode: 'live', current_password: PASSWORD }),
      403,
      'FORBIDDEN',
    );
    const superAdmin = await createUserWithRoles(['super_admin']);
    expectError(
      await put(superAdmin, '/integrations/email', { mode: 'live' }),
      403,
      'REAUTH_REQUIRED',
    );
    // Tests run without SMTP_HOST and with local storage: neither can go live.
    const email = expectError(
      await put(superAdmin, '/integrations/email', { mode: 'live', current_password: PASSWORD }),
      503,
      'PROVIDER_NOT_CONFIGURED',
    );
    expect((email.details as { missing: string[] }).missing).toContain('SMTP_HOST');
    expectError(
      await put(superAdmin, '/integrations/payment', { mode: 'live', current_password: PASSWORD }),
      503,
      'PROVIDER_NOT_CONFIGURED',
    );
    const rows = await prisma.audit_logs.findMany({
      where: {
        action: { startsWith: 'integration.' },
        actor_id: { in: [editor.id, superAdmin.id] },
      },
      select: { before_data: true, after_data: true },
    });
    expect(rows.length).toBeGreaterThan(0);
    for (const secret of [...secrets(), PASSWORD])
      expect(JSON.stringify(rows)).not.toContain(secret);
  });

  it('the test endpoint only messages the acting staff member and never creates a payment', async () => {
    const mails: MailMessage[] = [];
    setMailerForTests({
      name: 'fake',
      send: (m) => (mails.push(m), Promise.resolve({ messageId: 'm1' })),
    });
    const res = await adminPost(editor, '/integrations/email/test', {});
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ provider: 'email', ok: true, tested_by: editor.id });
    expect(mails.map((m) => m.to)).toEqual([editor.email]);
    const listed = await adminGet(viewer, '/integrations');
    expect(
      (listed.body.results as { provider: string; last_test: unknown }[]).find(
        (r) => r.provider === 'email',
      )?.last_test,
    ).toMatchObject({ ok: true });

    setMailerForTests({
      name: 'fake',
      send: () => Promise.reject(new Error('Connection refused')),
    });
    const failed = await adminPost(editor, '/integrations/email/test', {});
    expect(failed.status).toBe(200);
    expect(failed.body).toMatchObject({ ok: false, message: 'Connection refused' });

    expectError(await adminPost(editor, '/integrations/sms/test', {}), 409, 'NO_PHONE');
    const phone = `+26599${String(Date.now()).slice(-7)}`;
    await prisma.users.update({ where: { id: editor.id }, data: { phone } });
    const texts: SmsMessage[] = [];
    setSmsProviderForTests({
      name: 'fake-sms',
      send: (m) => (texts.push(m), Promise.resolve({ messageId: null })),
    });
    expect((await adminPost(editor, '/integrations/sms/test', {})).body.ok).toBe(true);
    expect(texts.map((t) => t.to)).toEqual([phone]);

    const payments = await prisma.payments.count();
    const payment = await adminPost(editor, '/integrations/payment/test', {});
    expect(payment.body).toMatchObject({ ok: true });
    expect(await prisma.payments.count()).toBe(payments);
    expect((await adminPost(editor, '/integrations/storage/test', {})).body).toMatchObject({
      ok: true,
    });
    expect(
      await prisma.audit_logs.count({ where: { action: 'integration.test', actor_id: editor.id } }),
    ).toBeGreaterThanOrEqual(5);
    expectError(await adminPost(viewer, '/integrations/email/test', {}), 403, 'PERMISSION_DENIED');
    expectError(
      await adminPost(editor, '/integrations/email/test', { to: 'x@y.z' }),
      400,
      'VALIDATION_ERROR',
    );
  });
});
