import { z } from 'zod';
import { CURRENCIES } from '../common/money.js';
import { DEFAULT_PIPELINES, pipelineSchema } from './pipelines.js';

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
}

const days = (max: number, min = 1) => z.number().int().min(min).max(max);
const decimalText = (pattern: RegExp, message: string) =>
  z.union([z.number().nonnegative().finite(), z.string().trim().regex(pattern, message)]);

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
    key: 'revisions.free_window_days',
    group: 'revisions',
    type: 'integer',
    description: 'Free correction window after delivery, in days (not enforced yet)',
    schema: days(365, 0),
    default: 7,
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
            })
            .strict(),
        ]),
      )
      .min(1)
      .max(20),
    default: null,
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
    description: 'Default linguist pay rate per unit for a service (MWK, at most 4 decimals)',
    schema: decimalText(/^\d{1,10}(\.\d{1,4})?$/, 'Use a number with at most 4 decimals'),
    default: null,
    perService: true,
  },
];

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
