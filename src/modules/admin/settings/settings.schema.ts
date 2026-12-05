import { z } from 'zod';

const currentPassword = z.string().max(200).optional();

/* Settings ----------------------------------------------------------------------- */

export const settingKeyParams = z.object({
  key: z
    .string()
    .trim()
    .min(3)
    .max(80)
    .regex(/^[a-z0-9_.]+$/, 'Use lower-case letters, digits, "_" and "."'),
});

/** value: checked against the key's schema in the settings registry. */
export const putSettingBody = z
  .object({
    value: z.unknown().refine((v) => v !== undefined && v !== null, 'value is required'),
    current_password: currentPassword,
  })
  .strict();
export type PutSettingBody = z.infer<typeof putSettingBody>;

/* Integrations -------------------------------------------------------------------- */

export const PROVIDERS = ['payment', 'sms', 'whatsapp', 'email', 'storage'] as const;
export type Provider = (typeof PROVIDERS)[number];

export const providerParams = z.object({
  provider: z.enum(PROVIDERS, { message: `Use one of: ${PROVIDERS.join(', ')}` }),
});

/**
 * Non-secret configuration per provider. Secrets (API keys, passwords, tokens) are never
 * accepted here: they live only in environment variables (see docs).
 */
export const PROVIDER_CONFIG = {
  payment: z.object({}).strict(),
  sms: z.object({ sender_name: z.string().trim().min(1).max(11).optional() }).strict(),
  whatsapp: z.object({ business_name: z.string().trim().min(1).max(100).optional() }).strict(),
  email: z
    .object({
      from_name: z.string().trim().min(1).max(100).optional(),
      reply_to: z.string().trim().toLowerCase().max(254).pipe(z.email()).optional(),
    })
    .strict(),
  storage: z.object({}).strict(),
} as const satisfies Record<Provider, z.ZodType>;

export const putIntegrationBody = z
  .object({
    enabled: z.boolean().optional(),
    mode: z.enum(['sandbox', 'live']).optional(),
    /** Checked against PROVIDER_CONFIG for the provider in the path. */
    config: z.record(z.string(), z.unknown()).optional(),
    current_password: currentPassword,
  })
  .strict()
  .refine(
    (b) => b.enabled !== undefined || b.mode !== undefined || b.config !== undefined,
    'Send enabled, mode or config',
  );
export type PutIntegrationBody = z.infer<typeof putIntegrationBody>;

export const emptyBody = z.object({}).strict();
