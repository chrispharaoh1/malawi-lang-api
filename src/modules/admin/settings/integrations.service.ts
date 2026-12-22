import { randomUUID } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { AppError, ForbiddenError, ValidationError } from '../../../common/errors.js';
import type { AuthUser } from '../../../common/types.js';
import { emailProvider, env, isProduction } from '../../../config/env.js';
import { fromAddress, mailer } from '../../../lib/mailer.js';
import { paymentProvider } from '../../../lib/payments/index.js';
import { smsProvider } from '../../../lib/sms.js';
import { storage } from '../../../lib/storage.js';
import { whatsappProvider } from '../../../lib/whatsapp.js';
import { auditService, type AuditContext } from '../../../services/audit.service.js';
import { SUPER_ADMIN } from '../roles/roles.service.js';
import { adminSettingsRepository as repo, type SettingRow } from './settings.repository.js';
import {
  PROVIDER_CONFIG,
  PROVIDERS,
  type Provider,
  type PutIntegrationBody,
} from './settings.schema.js';

/*
 * Integrations (API_Endpoints.md, Admin > Audit, settings, compliance and utilities).
 *
 * Secrets live ONLY in environment variables (validated by src/config/env.ts); the database
 * never holds them and no response or log shows them: the API reports only whether each one
 * is set. The settings row "integrations.<provider>" (category integrations) keeps what
 * staff choose: enabled, mode (sandbox or live), non-secret config, and the last test.
 *
 * In Phase 1 the adapters still choose themselves from the environment (e.g.
 * PAYMENT_PROVIDER_MODE, EMAIL_PROVIDER, STORAGE_DRIVER); the stored mode is the recorded choice,
 * shown next to the effective one ("matches_environment"). Switching to live needs a super
 * admin and the password again, and is refused (503 PROVIDER_NOT_CONFIGURED) when the
 * environment cannot run the provider live (variables missing, or no live adapter yet).
 */

type Mode = 'sandbox' | 'live';

interface EnvironmentStatus {
  adapter: string;
  mode: Mode;
  /** Can this provider run live with the current environment and code? */
  live_available: boolean;
  live_unavailable_reason: string | null;
  /** Secret and required variables: names and whether they are set (never values). */
  variables: { name: string; secret: boolean; set: boolean }[];
  /** Non-secret facts about the running configuration, partly masked. */
  summary: Record<string, string | number | boolean | null>;
}

interface StoredIntegration {
  enabled: boolean;
  mode: Mode;
  config: Record<string, unknown>;
  last_test: {
    ok: boolean;
    message: string;
    tested_at: string;
    tested_by: string;
  } | null;
}

/** "ab…yz" for longer values, "***" for short ones; null when unset. */
export function maskValue(value: string | undefined | null): string | null {
  if (!value) return null;
  return value.length > 8 ? `${value.slice(0, 2)}…${value.slice(-2)}` : '***';
}

const variable = (name: string, value: unknown, secret: boolean) => ({
  name,
  secret,
  set: value !== undefined && value !== null && value !== '',
});

/** What the environment and the code can do for each provider. */
export function environmentStatus(provider: Provider): EnvironmentStatus {
  switch (provider) {
    case 'payment':
      return {
        adapter: env.PAYMENT_PROVIDER_MODE === 'sandbox' ? 'simulator' : 'none',
        mode: env.PAYMENT_PROVIDER_MODE === 'live' ? 'live' : 'sandbox',
        live_available: false,
        live_unavailable_reason:
          'No live payment adapter is written yet (Airtel Money, TNM Mpamba and card need a chosen provider)',
        variables: [variable('PAYMENT_PROVIDER_MODE', env.PAYMENT_PROVIDER_MODE, false)],
        summary: {
          environment_mode: env.PAYMENT_PROVIDER_MODE,
          simulator_confirm_seconds: env.PAYMENT_SIMULATOR_CONFIRM_SECONDS ?? null,
        },
      };
    case 'email': {
      const smtp = emailProvider === 'smtp';
      const from = fromAddress({ from: env.MAIL_FROM, fromName: env.MAIL_FROM_NAME });
      return {
        adapter: smtp ? 'smtp' : emailProvider === 'outbox' ? 'outbox-dev' : 'log',
        mode: smtp ? 'live' : 'sandbox',
        live_available: smtp,
        live_unavailable_reason: smtp
          ? null
          : 'Set EMAIL_PROVIDER=smtp with SMTP_HOST, SMTP_USER, SMTP_PASSWORD and MAIL_FROM',
        variables: [
          variable('EMAIL_PROVIDER', env.EMAIL_PROVIDER, false),
          variable('SMTP_HOST', env.SMTP_HOST, false),
          variable('SMTP_PORT', env.SMTP_PORT, false),
          variable('SMTP_SECURE', env.SMTP_SECURE, false),
          variable('SMTP_USER', env.SMTP_USER, true),
          variable('SMTP_PASSWORD', env.SMTP_PASSWORD, true),
          variable('MAIL_FROM', env.MAIL_FROM, false),
          variable('MAIL_FROM_NAME', env.MAIL_FROM_NAME, false),
        ],
        summary: {
          host: env.SMTP_HOST ?? null,
          port: env.SMTP_PORT ?? null,
          secure: env.SMTP_SECURE ?? false,
          user: maskValue(env.SMTP_USER),
          from: env.MAIL_FROM ? `${from.name} <${from.address}>` : null,
        },
      };
    }
    case 'sms':
      return {
        adapter: isProduction ? 'none' : 'dev-sms',
        mode: 'sandbox',
        live_available: false,
        live_unavailable_reason: 'No live SMS adapter is written yet (Phase 2)',
        variables: [
          variable('SMS_PROVIDER', env.SMS_PROVIDER, false),
          variable('SMS_API_KEY', env.SMS_API_KEY, true),
          variable('SMS_SENDER_ID', env.SMS_SENDER_ID, false),
        ],
        summary: { provider: env.SMS_PROVIDER ?? null, sender_id: env.SMS_SENDER_ID ?? null },
      };
    case 'whatsapp':
      return {
        adapter: isProduction ? 'none' : 'dev-whatsapp',
        mode: 'sandbox',
        live_available: false,
        live_unavailable_reason: 'No live WhatsApp adapter is written yet (Phase 2)',
        variables: [
          variable('WHATSAPP_API_URL', env.WHATSAPP_API_URL, false),
          variable('WHATSAPP_ACCESS_TOKEN', env.WHATSAPP_ACCESS_TOKEN, true),
          variable('WHATSAPP_PHONE_NUMBER_ID', env.WHATSAPP_PHONE_NUMBER_ID, false),
        ],
        summary: {
          api_url: env.WHATSAPP_API_URL ?? null,
          phone_number_id: maskValue(env.WHATSAPP_PHONE_NUMBER_ID),
        },
      };
    case 'storage': {
      const s3 = env.STORAGE_DRIVER === 's3';
      return {
        adapter: env.STORAGE_DRIVER,
        mode: s3 ? 'live' : 'sandbox',
        live_available: s3,
        live_unavailable_reason: s3
          ? null
          : 'Set STORAGE_DRIVER=s3 with S3_BUCKET, S3_ACCESS_KEY and S3_SECRET_KEY',
        variables: [
          variable('STORAGE_DRIVER', env.STORAGE_DRIVER, false),
          variable('S3_ENDPOINT', env.S3_ENDPOINT, false),
          variable('S3_REGION', env.S3_REGION, false),
          variable('S3_BUCKET', env.S3_BUCKET, false),
          variable('S3_ACCESS_KEY', env.S3_ACCESS_KEY, true),
          variable('S3_SECRET_KEY', env.S3_SECRET_KEY, true),
          variable('STORAGE_SIGNING_SECRET', env.STORAGE_SIGNING_SECRET, true),
        ],
        summary: {
          driver: env.STORAGE_DRIVER,
          bucket: env.S3_BUCKET ?? null,
          region: env.S3_REGION ?? null,
          endpoint: env.S3_ENDPOINT ?? null,
        },
      };
    }
  }
}

const settingKey = (provider: Provider) => `integrations.${provider}`;

function stored(provider: Provider, row: SettingRow | null): StoredIntegration {
  const value = (row?.value ?? {}) as Partial<StoredIntegration>;
  return {
    enabled: typeof value.enabled === 'boolean' ? value.enabled : true,
    mode:
      value.mode === 'live' || value.mode === 'sandbox'
        ? value.mode
        : environmentStatus(provider).mode,
    config: value.config && typeof value.config === 'object' ? value.config : {},
    last_test: value.last_test ?? null,
  };
}

function toIntegration(provider: Provider, row: SettingRow | null) {
  const environment = environmentStatus(provider);
  const state = stored(provider, row);
  return {
    provider,
    enabled: state.enabled,
    mode: state.mode,
    config: state.config,
    environment,
    matches_environment: state.mode === environment.mode,
    last_test: state.last_test,
    updated_at: row?.updated_at ?? null,
    updated_by: row?.users ?? null,
  };
}

async function save(
  provider: Provider,
  next: StoredIntegration,
  userId: string,
  action: string,
  context: AuditContext,
  extra: Record<string, unknown> = {},
) {
  return repo.transaction(async (tx) => {
    const key = settingKey(provider);
    await repo.lockRow(tx, key);
    const before = await repo.findRow(key, tx);
    const row = await repo.upsert(tx, {
      key,
      value: next as unknown as Prisma.InputJsonValue,
      category: 'integrations',
      description: `Integration settings for ${provider} (no secrets: those are environment variables)`,
      updatedBy: userId,
    });
    await auditService.log({
      action,
      entityType: 'integration',
      entityId: row.id,
      before: { provider, ...stored(provider, before) },
      after: { provider, ...next, ...extra },
      context,
      tx,
    });
    return row;
  });
}

/** For requireReauth({ when }): switching to live needs the password again. */
export function integrationNeedsReauth(req: { body?: unknown }): boolean {
  return (req.body as { mode?: string } | undefined)?.mode === 'live';
}

async function runTest(provider: Provider, actor: { email: string | null; phone: string | null }) {
  switch (provider) {
    case 'email': {
      if (!actor.email)
        throw new AppError(409, 'NO_EMAIL', 'Your account has no email address to test with');
      const email = mailer();
      const result = await email.send({
        to: actor.email,
        subject: 'Test email from the admin integrations page',
        text: 'This is a test of the email integration. You asked for it from the admin integrations page; nobody else received it.',
        html: '<p>This is a test of the email integration. You asked for it from the admin integrations page; nobody else received it.</p>',
      });
      if (email.name === 'log')
        return 'Written to the log only (EMAIL_PROVIDER=log); nothing was sent';
      if (email.name === 'outbox-dev')
        return 'Written to ./outbox-dev (EMAIL_PROVIDER=outbox); nothing was sent';
      return `Sent to your own address with ${email.name}${result.messageId ? '' : ' (no message id)'}`;
    }
    case 'sms': {
      if (!actor.phone)
        throw new AppError(409, 'NO_PHONE', 'Your account has no phone number to test with');
      const provider = smsProvider();
      await provider.send({
        to: actor.phone,
        text: 'Test SMS from the admin integrations page.',
        event: 'integration_test',
      });
      return `Sent to your own phone with ${provider.name}`;
    }
    case 'whatsapp': {
      if (!actor.phone)
        throw new AppError(409, 'NO_PHONE', 'Your account has no phone number to test with');
      const provider = whatsappProvider();
      await provider.send({
        to: actor.phone,
        text: 'Test WhatsApp message from the admin integrations page.',
        templateId: null,
        event: 'integration_test',
      });
      return `Sent to your own phone with ${provider.name}`;
    }
    case 'payment': {
      // Never starts a payment: only checks that a provider can be chosen for a method.
      const provider = paymentProvider('airtel_money');
      return `Provider "${provider.name}" is available; no payment was created`;
    }
    case 'storage': {
      const key = `integration-tests/${randomUUID()}.txt`;
      const body = Buffer.from('integration test');
      const driver = storage();
      await driver.putObject(key, body, 'text/plain');
      const head = await driver.headObject(key);
      await driver.deleteObject(key);
      if (!head || head.size !== body.length)
        throw new Error('The test object could not be read back');
      return `Wrote, read and removed a ${body.length}-byte test object with ${env.STORAGE_DRIVER}`;
    }
  }
}

/** A short, safe failure message (no stack, capped). */
const failureMessage = (err: unknown) =>
  (err instanceof Error ? err.message : 'The test failed').replace(/\s+/g, ' ').slice(0, 300);

export const adminIntegrationsService = {
  async list() {
    const rows = await repo.listRows({ category: 'integrations' });
    const byKey = new Map(rows.map((r) => [r.setting_key, r]));
    return { results: PROVIDERS.map((p) => toIntegration(p, byKey.get(settingKey(p)) ?? null)) };
  },

  async put(user: AuthUser, provider: Provider, body: PutIntegrationBody, context: AuditContext) {
    const current = stored(provider, await repo.findRow(settingKey(provider)));
    let config = current.config;
    if (body.config !== undefined) {
      const parsed = PROVIDER_CONFIG[provider].safeParse(body.config);
      if (!parsed.success) {
        throw new ValidationError(
          'Only the listed non-secret settings are accepted; secrets belong in environment variables',
          {
            issues: parsed.error.issues.map((issue) => ({
              path: ['config', ...issue.path].join('.'),
              code: issue.code,
              message: issue.message,
            })),
          },
        );
      }
      config = parsed.data;
    }
    if (body.mode === 'live') {
      if (!user.roles.includes(SUPER_ADMIN)) {
        throw new ForbiddenError('Only a super admin can switch an integration to live');
      }
      const environment = environmentStatus(provider);
      if (!environment.live_available) {
        throw new AppError(503, 'PROVIDER_NOT_CONFIGURED', environment.live_unavailable_reason!, {
          provider,
          missing: environment.variables.filter((v) => !v.set).map((v) => v.name),
        });
      }
    }
    const next: StoredIntegration = {
      ...current,
      enabled: body.enabled ?? current.enabled,
      mode: body.mode ?? current.mode,
      config,
    };
    const row = await save(provider, next, user.id, 'integration.update', context);
    return toIntegration(provider, row);
  },

  /**
   * A safe connection test: only the acting staff member is ever messaged, no payment is
   * created. The result (ok, message, time) is stored with the integration and audited.
   * A failed test is still 200 with ok false.
   */
  async test(user: AuthUser, provider: Provider, context: AuditContext) {
    const actor = await repo.contactOf(user.id);
    let ok = true;
    let message: string;
    try {
      message = await runTest(provider, {
        email: actor?.email ?? null,
        phone: actor?.phone ?? null,
      });
    } catch (err) {
      if (err instanceof AppError && ['NO_EMAIL', 'NO_PHONE'].includes(err.code)) throw err;
      ok = false;
      message = failureMessage(err);
    }
    const current = stored(provider, await repo.findRow(settingKey(provider)));
    const testedAt = new Date().toISOString();
    const lastTest = { ok, message, tested_at: testedAt, tested_by: user.id };
    await save(provider, { ...current, last_test: lastTest }, user.id, 'integration.test', context);
    return { provider, ...lastTest };
  },
};
