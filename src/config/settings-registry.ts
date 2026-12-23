import { z } from 'zod';
import { CURRENCIES } from '../common/money.js';
import { DEFAULT_PIPELINES, pipelineSchema, STAFF_TASK_TYPES, TASK_TYPES } from './pipelines.js';
import { CHECK_CODES, QUALITY_CHECK_DEFAULTS } from './subtitle-rules.js';

/*
 * Every setting the API knows (settings.setting_key). GET /admin/settings lists these and
 * PUT /admin/settings/{key} accepts only these: an unknown key is 400 UNKNOWN_SETTING.
 * Each value is checked with the entry's schema, which matches what the code that reads the
 * setting accepts (src/services/settings.service.ts, public config and payment methods).
 *
 * Flags:
 *  - sensitive: the value is masked in GET /admin/settings and in the audit log, and changing
 *    it needs the staff member's password again. No key uses it yet; kept for future keys.
 *  - requiresReauth: changing it needs the password again (the value is shown in full).
 *  - alertSuperAdmins: every active super admin is told (in-app and email) when it changes.
 *
 * Keys ending in ".<service_code>" are patterns: one row per service.
 */

export type SettingType =
  'string' | 'integer' | 'number' | 'decimal' | 'boolean' | 'object' | 'array';

export interface SettingDefinition {
  key: string;
  /** settings.category (varchar 30). */
  group: string;
  type: SettingType;
  description: string;
  schema: z.ZodType;
  /** Used when no row exists (null: the feature is off or uses built-in behaviour). */
  default: unknown;
  sensitive?: boolean;
  requiresReauth?: boolean;
  alertSuperAdmins?: boolean;
  /** Pattern entries: the key is `${key}.<service_code>`. */
  perService?: boolean;
  /**
   * Values the schema accepts but this environment refuses (422 SETTING_NOT_ALLOWED): the
   * reason, or null when allowed.
   */
  refuse?: (value: unknown, nodeEnv: string) => string | null;
}

/** Longest maintenance message per language. */
export const MAINTENANCE_MESSAGE_MAX = 1000;

const days = (max: number, min = 1) => z.number().int().min(min).max(max);

const httpsUrl = z
  .string()
  .trim()
  .max(500)
  .pipe(z.url({ protocol: /^https$/, message: 'Use an https:// link' }));

/** Social networks shown on the website (GET /public/config social_links). */
export const SOCIAL_NETWORKS = [
  'facebook',
  'instagram',
  'x',
  'linkedin',
  'youtube',
  'tiktok',
] as const;
export const socialLinksSchema = z
  .object(Object.fromEntries(SOCIAL_NETWORKS.map((n) => [n, httpsUrl.optional()])))
  .strict();

export const WEEKDAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;
const clockTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:MM (24-hour)');
/** Opening hours in Malawi time: one entry per group of days; days not listed are closed. */
export const businessHoursSchema = z
  .array(
    z
      .object({
        days: z
          .array(z.enum(WEEKDAYS))
          .min(1)
          .max(7)
          .refine((d) => new Set(d).size === d.length, 'A day is listed twice'),
        opens: clockTime,
        closes: clockTime,
      })
      .strict()
      .refine((p) => p.opens < p.closes, {
        message: 'closes must be after opens',
        path: ['closes'],
      }),
  )
  .max(7)
  .refine(
    (periods) => {
      const all = periods.flatMap((p) => p.days);
      return new Set(all).size === all.length;
    },
    { message: 'Each day may appear in one entry only' },
  );

/**
 * Environment variables that may hold the PayPal client secret (payments.paypal.secret_ref).
 * Only names declared in src/config/env.ts are accepted, so a setting can never point at
 * another secret.
 */
export const PAYPAL_SECRET_VARIABLES = [
  'PAYPAL_CLIENT_SECRET',
  'PAYPAL_SANDBOX_CLIENT_SECRET',
  'PAYPAL_LIVE_CLIENT_SECRET',
] as const;
const decimalText = (pattern: RegExp, message: string) =>
  z.union([z.number().nonnegative().finite(), z.string().trim().regex(pattern, message)]);

const rateText = decimalText(/^\d{1,10}(\.\d{1,4})?$/, 'Use a number with at most 4 decimals');
/** Linguist task types: the ones paid per unit (staff steps are not). */
const PAID_TASK_TYPES = TASK_TYPES.filter((t) => !STAFF_TASK_TYPES.has(t));
/** pay.task_rates.<service_code>: a rate per linguist task type. */
export const taskRatesSchema = z
  .object(Object.fromEntries(PAID_TASK_TYPES.map((t) => [t, rateText.optional()])))
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'Give a rate for at least one task type');

const DEFINITIONS: SettingDefinition[] = [
  /* General -------------------------------------------------------------------- */
  {
    key: 'business.name',
    group: 'general',
    type: 'string',
    description: 'Business name shown on invoices, receipts and emails',
    schema: z.string().trim().min(1).max(150),
    default: 'Malawi Language Services',
  },
  {
    key: 'currency.default',
    group: 'general',
    type: 'string',
    description: 'Default currency for new projects and the website',
    schema: z.enum(CURRENCIES),
    default: 'MWK',
  },
  {
    key: 'contact.email',
    group: 'contact',
    type: 'string',
    description: 'Contact email shown on the website (GET /public/config)',
    schema: z.string().trim().toLowerCase().max(254).pipe(z.email()),
    default: null,
  },
  {
    key: 'contact.phone',
    group: 'contact',
    type: 'string',
    description: 'Contact phone shown on the website',
    schema: z.string().trim().min(3).max(40),
    default: null,
  },
  {
    key: 'contact.whatsapp',
    group: 'contact',
    type: 'string',
    description: 'WhatsApp number shown on the website',
    schema: z.string().trim().min(3).max(40),
    default: null,
  },
  {
    key: 'contact.address',
    group: 'contact',
    type: 'string',
    description: 'Postal or office address shown on the website',
    schema: z.string().trim().min(1).max(500),
    default: null,
  },
  {
    key: 'contact.social_links',
    group: 'contact',
    type: 'object',
    description: `Social media links shown on the website, by network (${SOCIAL_NETWORKS.join(', ')}); https links only`,
    schema: socialLinksSchema,
    default: null,
  },
  {
    key: 'contact.business_hours',
    group: 'contact',
    type: 'array',
    description:
      'Opening hours (Malawi time) shown on the website: [{ "days": ["mon", ...], "opens": "08:00", "closes": "17:00" }]; days not listed are closed',
    schema: businessHoursSchema,
    default: null,
  },
  /* Files ---------------------------------------------------------------------- */
  {
    key: 'files.max_size_gb',
    group: 'files',
    type: 'number',
    description: 'Largest upload per file, in GB',
    schema: z.number().positive().max(100),
    default: 5,
  },
  {
    key: 'files.retention_source_days',
    group: 'files',
    type: 'integer',
    description:
      'Days to keep source media after the project is completed (file-retention job; dry run until files.retention_delete_enabled)',
    schema: days(3650),
    default: 90,
  },
  {
    key: 'files.retention_deliverable_days',
    group: 'files',
    type: 'integer',
    description:
      'Days to keep deliverables after approval (file-retention job; dry run until files.retention_delete_enabled)',
    schema: days(3650),
    default: 365,
  },
  {
    key: 'files.retention_delete_enabled',
    group: 'files',
    type: 'boolean',
    description:
      'false (default): the file-retention job only reports what it would remove. true: it removes those files from storage. Files of disputed or unpaid projects are never removed.',
    schema: z.boolean(),
    default: false,
    requiresReauth: true,
    alertSuperAdmins: true,
  },
  {
    key: 'files.allow_unscanned_submit',
    group: 'files',
    type: 'boolean',
    description:
      'Allow submitting a project whose files are not virus-scanned yet (scan pending or failed). Default: on in development and test, off in production. Infected files are always refused.',
    schema: z.boolean(),
    default: null,
    requiresReauth: true,
  },
  {
    key: 'files.scan_mode',
    group: 'files',
    type: 'string',
    description:
      'How uploads are virus-scanned (scan-file job, right after the upload). "clamav": scanned by clamd (CLAMAV_HOST); without CLAMAV_HOST each scan ends in "failed" (scanner_not_configured). "off": not scanned, marked clean with scan_skipped true (development and test only; refused in production, where a stored "off" also counts as failed). Default: "off" in development and test, "clamav" in production.',
    schema: z.enum(['off', 'clamav']),
    default: null,
    requiresReauth: true,
    alertSuperAdmins: true,
    refuse: (value, nodeEnv) =>
      value === 'off' && nodeEnv === 'production'
        ? 'Virus scanning cannot be turned off in production'
        : null,
  },
  {
    key: 'files.staff_access_while_scanning',
    group: 'files',
    type: 'boolean',
    description:
      'true (default): staff who may open a file can download or stream it while its scan is pending or failed (audited with the scan status). Clients and linguists only get clean files; infected files are never served.',
    schema: z.boolean(),
    default: true,
    requiresReauth: true,
  },
  {
    key: 'revisions.free_window_days',
    group: 'revisions',
    type: 'integer',
    description: 'Free correction window after delivery, in days (not enforced yet)',
    schema: days(365, 0),
    default: 7,
  },
  {
    key: 'revisions.decline_window_hours',
    group: 'revisions',
    type: 'integer',
    description:
      'Hours after a revision request during which staff may decline it (POST /admin/revisions/{id}/decision), as long as the work has not been started again (default 72)',
    schema: z
      .number()
      .int()
      .min(1)
      .max(24 * 60),
    default: 72,
  },
  {
    key: 'delivery.require_payment',
    group: 'deliverables',
    type: 'boolean',
    description:
      'true (default): a deliverable cannot be published while an issued invoice of its project is unpaid (409 PAYMENT_REQUIRED), unless the client organisation has payment terms (payment_terms_days above 0) or a super admin overrides with a reason. false: publishing does not look at invoices.',
    schema: z.boolean(),
    default: true,
    requiresReauth: true,
    alertSuperAdmins: true,
  },
  {
    key: 'deliverables.auto_complete_days',
    group: 'deliverables',
    type: 'integer',
    description: 'Days after delivery before an unanswered deliverable is approved automatically',
    schema: days(365),
    default: 14,
  },
  /* Quotes, invoices and payments ---------------------------------------------- */
  {
    key: 'quotes.valid_days',
    group: 'quotes',
    type: 'integer',
    description: 'Days a new quote is valid',
    schema: days(365),
    default: 14,
  },
  {
    key: 'quotes.approval_threshold',
    group: 'quotes',
    type: 'decimal',
    description: 'Quotes with a total at or above this amount need quotes:approve to be sent',
    schema: decimalText(/^\d+(\.\d+)?$/, 'Use a number such as 500000'),
    default: null,
  },
  {
    key: 'invoices.due_days',
    group: 'finance',
    type: 'integer',
    description: 'Days until an invoice is due',
    schema: days(365, 0),
    default: 7,
  },
  {
    key: 'finance.approval_threshold_minor',
    group: 'finance',
    type: 'object',
    description:
      "Per currency, in minor units (tambala, cents): above it, recording or confirming a payment re-confirms the staff member's own password (not a second approver)",
    schema: z
      .object(
        Object.fromEntries(
          CURRENCIES.map((c) => [c, z.number().int().min(0).max(999_999_999_999_999).optional()]),
        ),
      )
      .strict(),
    default: null,
  },
  {
    key: 'payments.bank_details',
    group: 'finance',
    type: 'object',
    description:
      'Bank account shown to clients paying by bank transfer. Changing it needs your password and every super admin is told.',
    schema: z
      .record(z.string().trim().min(1).max(60), z.string().trim().max(500))
      .refine((v) => Object.keys(v).length >= 1 && Object.keys(v).length <= 20, {
        message: 'Give between 1 and 20 fields',
      }),
    default: null,
    requiresReauth: true,
    alertSuperAdmins: true,
  },
  {
    key: 'payments.methods',
    group: 'finance',
    type: 'array',
    description: 'Payment methods offered on the website, in order, with on/off switches',
    schema: z
      .array(
        z.union([
          z.string().trim().min(1).max(30),
          z
            .object({
              code: z.string().trim().min(1).max(30),
              name: z
                .union([z.string().max(60), z.record(z.string(), z.string().max(60))])
                .optional(),
              enabled: z.boolean().optional(),
              /** Narrow the currencies the method is offered in (default: all it supports). */
              currencies: z.array(z.enum(CURRENCIES)).min(1).max(2).optional(),
              /** Logo shown on the payment screen (https). */
              logo_url: httpsUrl.optional(),
            })
            .strict(),
        ]),
      )
      .min(1)
      .max(20),
    default: null,
  },
  /*
   * PayPal (USD only). Off unless every key below is set, "paypal" is listed and enabled in
   * payments.methods, and the secret variable named by secret_ref is set. mode "live" works
   * only with PAYMENT_PROVIDER_MODE=live, mode "sandbox" only with PAYMENT_PROVIDER_MODE=sandbox.
   */
  {
    key: 'payments.paypal.client_id',
    group: 'finance',
    type: 'string',
    description: 'PayPal REST app client id (not secret). The secret stays in the environment.',
    schema: z.string().trim().min(10).max(200),
    default: null,
    requiresReauth: true,
    alertSuperAdmins: true,
  },
  {
    key: 'payments.paypal.secret_ref',
    group: 'finance',
    type: 'string',
    description: `Name of the environment variable holding the PayPal client secret: ${PAYPAL_SECRET_VARIABLES.join(', ')}. The secret itself is never stored in the database.`,
    schema: z.enum(PAYPAL_SECRET_VARIABLES),
    default: 'PAYPAL_CLIENT_SECRET',
    requiresReauth: true,
    alertSuperAdmins: true,
  },
  {
    key: 'payments.paypal.mode',
    group: 'finance',
    type: 'string',
    description:
      'sandbox (PayPal test accounts, no real money) or live. Must match PAYMENT_PROVIDER_MODE, otherwise PayPal is off.',
    schema: z.enum(['sandbox', 'live']),
    default: 'sandbox',
    requiresReauth: true,
    alertSuperAdmins: true,
  },
  {
    key: 'payments.paypal.webhook_id',
    group: 'finance',
    type: 'string',
    description:
      'Id of the webhook created in the PayPal app for POST /api/v1/webhooks/payments/paypal; used to verify webhook signatures',
    schema: z.string().trim().min(5).max(100),
    default: null,
    requiresReauth: true,
    alertSuperAdmins: true,
  },
  /* Support ----------------------------------------------------------------------- */
  {
    key: 'support.first_response_hours',
    group: 'support',
    type: 'number',
    description: 'Hours to the first answer on a new support ticket',
    schema: z
      .number()
      .positive()
      .max(24 * 30),
    default: 24,
  },
  /* Tasks ------------------------------------------------------------------------- */
  {
    key: 'tasks.wait_for_staff_steps',
    group: 'tasks',
    type: 'boolean',
    description:
      'true (default): a linguist task waits for every earlier step of its order, staff steps (intake check, quality review) included. false: linguist tasks wait only for earlier linguist tasks; unfinished staff steps no longer block them.',
    schema: z.boolean(),
    default: true,
  },
  /* Quality review: limits of the automatic checks (GET /admin/tasks/{id}/work) ------ */
  {
    key: 'quality.checks.max_cps',
    group: 'quality',
    type: 'number',
    description:
      'Automatic review check: the highest reading speed of a subtitle cue, in characters per second (default 25)',
    schema: z.number().positive().max(100),
    default: QUALITY_CHECK_DEFAULTS.max_cps,
  },
  {
    key: 'quality.checks.max_chars_per_line',
    group: 'quality',
    type: 'integer',
    description: 'Automatic review check: the most characters on one subtitle line (default 42)',
    schema: z.number().int().min(10).max(200),
    default: QUALITY_CHECK_DEFAULTS.max_chars_per_line,
  },
  {
    key: 'quality.checks.max_lines_per_cue',
    group: 'quality',
    type: 'integer',
    description: 'Automatic review check: the most lines in one subtitle cue (default 2)',
    schema: z.number().int().min(1).max(10),
    default: QUALITY_CHECK_DEFAULTS.max_lines_per_cue,
  },
  {
    key: 'quality.checks.min_gap_ms',
    group: 'quality',
    type: 'integer',
    description:
      'Automatic review check: the smallest gap between two cues in milliseconds; touching cues (gap 0) are allowed (default 80)',
    schema: z.number().int().min(0).max(10_000),
    default: QUALITY_CHECK_DEFAULTS.min_gap_ms,
  },
  {
    key: 'quality.checks.block_submit',
    group: 'quality',
    type: 'array',
    description:
      'Which automatic checks stop a linguist from submitting. false (default): none; every check is a warning, stored with the submission and shown to the reviewer. true: the checks that blocked before Prompt B7 (EMPTY_TEXT, TOO_MANY_LINES, LINE_TOO_LONG, READING_SPEED_TOO_HIGH, TOO_SHORT, TOO_LONG, OVERLAP, GAP_TOO_SMALL, BEYOND_MEDIA_END, UNCLEAR_WITHOUT_MARKER, MISSING_SPEAKER). Or a list of check codes: only those block.',
    schema: z.union([z.boolean(), z.array(z.enum(CHECK_CODES)).max(CHECK_CODES.length)]),
    default: false,
  },
  /* Per service --------------------------------------------------------------------- */
  {
    key: 'tasks.pipeline',
    group: 'tasks',
    type: 'array',
    description: "A service's task pipeline (steps in order); the built-in pipeline when not set",
    schema: pipelineSchema,
    default: null,
    perService: true,
  },
  {
    key: 'pay.default_rate',
    group: 'pay',
    type: 'decimal',
    description:
      'Default linguist pay rate per unit for a service (MWK, at most 4 decimals); used when pay.task_rates.<service> has no rate for the task type',
    schema: rateText,
    default: null,
    perService: true,
  },
  {
    key: 'pay.task_rates',
    group: 'pay',
    type: 'object',
    description:
      'Linguist pay rate per unit for each task type of a service, e.g. { "transcribe": "600", "proofread": "250" } (MWK, at most 4 decimals). A skill rate_override comes first; pay.default_rate.<service> is the fallback.',
    schema: taskRatesSchema,
    default: null,
    perService: true,
  },
  /* Maintenance mode: changed only with POST /admin/maintenance-mode -------------- */
  ...maintenanceDefinitions(),
];

/**
 * Maintenance mode keys (src/services/maintenance-mode.service.ts). Listed in GET
 * /admin/settings, but PUT /admin/settings refuses them (422 SETTING_NOT_ALLOWED): the switch
 * goes through POST /admin/maintenance-mode, which audits it and clears the gate's cache.
 * No row means off: the seed never writes them.
 */
function maintenanceDefinitions(): SettingDefinition[] {
  const refuse = () => 'Use POST /admin/maintenance-mode to change maintenance mode';
  const message = z.string().trim().max(MAINTENANCE_MESSAGE_MAX).nullable();
  return [
    {
      key: 'maintenance.enabled',
      group: 'maintenance',
      type: 'boolean',
      description:
        'Maintenance mode: while true, the API answers 503 MAINTENANCE_MODE to everyone except allowed staff, health checks, the public status and payment webhooks',
      schema: z.boolean(),
      default: false,
      refuse,
    },
    {
      key: 'maintenance.message_en',
      group: 'maintenance',
      type: 'string',
      description: 'Maintenance message shown to visitors (English)',
      schema: message,
      default: null,
      refuse,
    },
    {
      key: 'maintenance.message_ny',
      group: 'maintenance',
      type: 'string',
      description: 'Maintenance message shown to visitors (Chichewa, typed by staff)',
      schema: message,
      default: null,
      refuse,
    },
    {
      key: 'maintenance.ends_at',
      group: 'maintenance',
      type: 'string',
      description: 'Expected end of maintenance (ISO date and time); sets Retry-After',
      schema: z.iso.datetime({ offset: true }).nullable(),
      default: null,
      refuse,
    },
    {
      key: 'maintenance.allow_admin_sign_in',
      group: 'maintenance',
      type: 'boolean',
      description:
        'While maintenance is on, admins may also sign in and work (super admins always may)',
      schema: z.boolean(),
      default: true,
      refuse,
    },
  ];
}

export const SETTINGS_REGISTRY: readonly SettingDefinition[] = DEFINITIONS;

const byKey = new Map(DEFINITIONS.filter((d) => !d.perService).map((d) => [d.key, d]));
const patterns = DEFINITIONS.filter((d) => d.perService);

/** The definition of a key and, for per-service keys, the service code. */
export function findSetting(
  key: string,
): { definition: SettingDefinition; serviceCode: string | null } | null {
  const exact = byKey.get(key);
  if (exact) return { definition: exact, serviceCode: null };
  for (const definition of patterns) {
    const prefix = `${definition.key}.`;
    if (key.startsWith(prefix)) {
      const serviceCode = key.slice(prefix.length);
      if (/^[a-z0-9_]{1,30}$/.test(serviceCode)) return { definition, serviceCode };
    }
  }
  return null;
}

/** The default for a key (built-in pipeline for tasks.pipeline.<code>). */
export function defaultFor(definition: SettingDefinition, serviceCode: string | null): unknown {
  if (definition.key === 'tasks.pipeline' && serviceCode) {
    return DEFAULT_PIPELINES[serviceCode] ?? null;
  }
  return definition.default;
}

export const MASK = '********';
