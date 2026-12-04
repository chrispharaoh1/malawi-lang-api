import 'dotenv/config';
import { z } from 'zod';

/** Treats an empty value (e.g. `FOO=` copied from .env.example) as not set. */
const emptyToUndefined = (value: unknown) =>
  typeof value === 'string' && value.trim() === '' ? undefined : value;

const optionalString = z.preprocess(emptyToUndefined, z.string().trim().optional());
const optionalUrl = z.preprocess(emptyToUndefined, z.url().optional());
const optionalPort = z.preprocess(
  emptyToUndefined,
  z.coerce.number().int().min(1).max(65535).optional(),
);
const optionalBoolean = z.preprocess(
  emptyToUndefined,
  z
    .enum(['true', 'false'])
    .transform((v) => v === 'true')
    .optional(),
);

const envSchema = z.object({
  // Required now
  NODE_ENV: z.enum(['development', 'test', 'production']),
  PORT: z.coerce.number().int().min(1).max(65535),
  DATABASE_URL: z.string().trim().min(1),

  // Server
  LOG_LEVEL: z.preprocess(
    emptyToUndefined,
    z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).optional(),
  ),
  CORS_ORIGINS: z.preprocess(emptyToUndefined, z.string().default('http://localhost:3000')),

  // Redis (jobs, cache)
  REDIS_URL: optionalUrl,

  // Authentication (required)
  JWT_ACCESS_SECRET: z.string().min(32, 'must be at least 32 characters'),
  /** Key for hashing refresh tokens and one-time tokens before they are stored. */
  JWT_REFRESH_SECRET: z.string().min(32, 'must be at least 32 characters'),
  /** Access token lifetime: a number followed by s, m, h or d (e.g. 15m). */
  ACCESS_TOKEN_TTL: z.preprocess(
    emptyToUndefined,
    z
      .string()
      .regex(/^\d+[smhd]$/, 'must look like 15m, 900s, 1h or 1d')
      .default('15m'),
  ),
  REFRESH_TOKEN_TTL_DAYS: z.preprocess(
    emptyToUndefined,
    z.coerce.number().int().positive().max(365).default(30),
  ),
  /** Public website address, used for links in emails. */
  APP_URL: z.preprocess(emptyToUndefined, z.url().default('http://localhost:3000')),

  // Google sign-in (optional: /auth/google returns 501 when not set)
  GOOGLE_CLIENT_ID: optionalString,

  // CAPTCHA on public forms (optional: skipped when CAPTCHA_SECRET is not set).
  // Any provider with the standard siteverify call: Cloudflare Turnstile (default), hCaptcha
  // (https://api.hcaptcha.com/siteverify) or reCAPTCHA (https://www.google.com/recaptcha/api/siteverify).
  CAPTCHA_SECRET: optionalString,
  CAPTCHA_VERIFY_URL: z.preprocess(
    emptyToUndefined,
    z.url().default('https://challenges.cloudflare.com/turnstile/v0/siteverify'),
  ),

  // Tests only: database used by Vitest (defaults to DATABASE_URL with the name transcript_test)
  DATABASE_URL_TEST: optionalString,

  // S3-compatible storage (MinIO locally)
  STORAGE_ENDPOINT: optionalUrl,
  STORAGE_REGION: optionalString,
  STORAGE_BUCKET: optionalString,
  STORAGE_ACCESS_KEY_ID: optionalString,
  STORAGE_SECRET_ACCESS_KEY: optionalString,
  STORAGE_FORCE_PATH_STYLE: optionalBoolean,

  // Mail
  SMTP_HOST: optionalString,
  SMTP_PORT: optionalPort,
  SMTP_USER: optionalString,
  SMTP_PASSWORD: optionalString,
  SMTP_SECURE: optionalBoolean,
  MAIL_FROM: optionalString,

  // SMS
  SMS_PROVIDER: optionalString,
  SMS_API_KEY: optionalString,
  SMS_SENDER_ID: optionalString,

  // WhatsApp
  WHATSAPP_API_URL: optionalUrl,
  WHATSAPP_ACCESS_TOKEN: optionalString,
  WHATSAPP_PHONE_NUMBER_ID: optionalString,

  // Payments: Airtel Money
  AIRTEL_MONEY_BASE_URL: optionalUrl,
  AIRTEL_MONEY_CLIENT_ID: optionalString,
  AIRTEL_MONEY_CLIENT_SECRET: optionalString,
  AIRTEL_MONEY_WEBHOOK_SECRET: optionalString,

  // Payments: TNM Mpamba
  TNM_MPAMBA_BASE_URL: optionalUrl,
  TNM_MPAMBA_API_KEY: optionalString,
  TNM_MPAMBA_API_SECRET: optionalString,
  TNM_MPAMBA_WEBHOOK_SECRET: optionalString,

  // Payments: card gateway
  CARD_GATEWAY_BASE_URL: optionalUrl,
  CARD_GATEWAY_PUBLIC_KEY: optionalString,
  CARD_GATEWAY_SECRET_KEY: optionalString,
  CARD_GATEWAY_WEBHOOK_SECRET: optionalString,
});

export type Env = z.infer<typeof envSchema>;

function loadEnv(): Env {
  const result = envSchema.safeParse(process.env);
  if (result.success) return result.data;

  const missing: string[] = [];
  const invalid: string[] = [];
  for (const issue of result.error.issues) {
    const key = issue.path.join('.');
    if (process.env[key] === undefined || process.env[key]?.trim() === '') missing.push(key);
    else invalid.push(`${key}: ${issue.message}`);
  }

  // Values are never printed, only variable names.
  const lines = ['Invalid environment configuration.'];
  if (missing.length) lines.push(`Missing required variables: ${missing.join(', ')}`);
  if (invalid.length) lines.push('Invalid variables:', ...invalid.map((l) => `  - ${l}`));
  lines.push('Check your .env file (see .env.example).');

  console.error(lines.join('\n'));
  process.exit(1);
}

export const env = loadEnv();

export const isDevelopment = env.NODE_ENV === 'development';
export const isTest = env.NODE_ENV === 'test';
export const isProduction = env.NODE_ENV === 'production';

/** CORS_ORIGINS is a comma-separated list. */
export const corsOrigins = env.CORS_ORIGINS.split(',')
  .map((origin) => origin.trim())
  .filter(Boolean);
