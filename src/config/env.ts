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

/** Exported for tests (src/config/env.test.ts). */
export const envSchema = z
  .object({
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
    /** Reverse proxies in front of the API (hops), so req.ip is the client: 0 when exposed directly. */
    TRUST_PROXY: z.preprocess(emptyToUndefined, z.coerce.number().int().min(0).max(5).default(1)),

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

    // File storage. "local" (default) keeps files under LOCAL_STORAGE_DIR and the API serves
    // signed URLs itself (development only). "s3" works with AWS S3, Cloudflare R2 and MinIO;
    // set S3_ENDPOINT for R2/MinIO (path-style addressing is then used).
    STORAGE_DRIVER: z.preprocess(emptyToUndefined, z.enum(['local', 's3']).default('local')),
    LOCAL_STORAGE_DIR: z.preprocess(emptyToUndefined, z.string().trim().default('./uploads-tmp')),
    /** Signs local-driver URLs; required when STORAGE_DRIVER=local. */
    STORAGE_SIGNING_SECRET: z.preprocess(
      emptyToUndefined,
      z.string().min(32, 'must be at least 32 characters').optional(),
    ),
    /** This API's base URL as browsers reach it (local-driver links). Default http://localhost:PORT. */
    PUBLIC_API_URL: optionalUrl,
    /**
     * Public base URL of website media (CDN, or the bucket's public-read "public/" prefix).
     * CMS images and voice samples are served as {PUBLIC_MEDIA_BASE_URL}/site/{id}/{name}.
     * Unset: 7-day signed links instead (fine for development, not stable for production).
     */
    PUBLIC_MEDIA_BASE_URL: optionalUrl,
    S3_ENDPOINT: optionalUrl,
    S3_REGION: optionalString,
    S3_BUCKET: optionalString,
    S3_ACCESS_KEY: optionalString,
    S3_SECRET_KEY: optionalString,
    SIGNED_URL_TTL_SECONDS: z.preprocess(
      emptyToUndefined,
      z.coerce.number().int().min(30).max(604_800).default(300),
    ),
    UPLOAD_PART_SIZE_MB: z.preprocess(
      emptyToUndefined,
      z.coerce.number().int().min(5).max(5000).default(8),
    ),
    PUBLIC_UPLOAD_MAX_MB: z.preprocess(
      emptyToUndefined,
      z.coerce.number().int().min(1).max(100).default(10),
    ),

    // Payments. sandbox = the built-in simulator (no real money); live = real providers.
    PAYMENT_PROVIDER_MODE: z.preprocess(
      emptyToUndefined,
      z.enum(['sandbox', 'live']).default('sandbox'),
    ),
    /** Simulator only: seconds after starting before a payment reports "confirmed". */
    PAYMENT_SIMULATOR_CONFIRM_SECONDS: z.preprocess(
      emptyToUndefined,
      z.coerce.number().int().min(0).max(3600).default(8),
    ),
    /**
     * Simulator only: HMAC secret for signed test webhooks (POST /webhooks/payments/simulator).
     * Unset: the simulator webhook answers 404 (the simulator is then polled only).
     */
    PAYMENT_SIMULATOR_WEBHOOK_SECRET: optionalString,

    /**
     * Raise the sign-in rate limits (POST /auth/login and /auth/google), e.g. for end-to-end
     * test runs. Honoured only when NODE_ENV is development or test; ignored, with a warning at
     * startup, in production (src/config/rate-limits.ts signInLimits).
     */
    SIGN_IN_RATE_LIMIT_PER_MINUTE: z.preprocess(
      emptyToUndefined,
      z.coerce.number().int().min(1).max(100_000).optional(),
    ),
    SIGN_IN_RATE_LIMIT_PER_ACCOUNT: z.preprocess(
      emptyToUndefined,
      z.coerce.number().int().min(1).max(100_000).optional(),
    ),

    // Background jobs (pg-boss, stored in PostgreSQL). Default: on in development, off elsewhere.
    RUN_WORKER_IN_API: optionalBoolean,

    // Media tools: full path to ffmpeg when it is not on the PATH (waveforms).
    FFMPEG_PATH: optionalString,
    /** Full path to ffprobe. Unset: next to FFMPEG_PATH, else "ffprobe" on the PATH. */
    FFPROBE_PATH: optionalString,

    // Virus scanning (setting files.scan_mode "clamav"): the clamd daemon, reached over TCP.
    // Unset CLAMAV_HOST: no scanner; with scan_mode "clamav" every scan ends in "failed"
    // (reason scanner_not_configured) instead of staying pending.
    CLAMAV_HOST: optionalString,
    CLAMAV_PORT: z.preprocess(
      emptyToUndefined,
      z.coerce.number().int().min(1).max(65535).default(3310),
    ),
    /** Longest one scan may take before it fails with reason "timeout" (seconds). */
    SCAN_TIMEOUT_SECONDS: z.preprocess(
      emptyToUndefined,
      z.coerce.number().int().min(5).max(3600).default(120),
    ),

    // Build information for GET /version (set at build or deploy time; never read from git).
    APP_VERSION: optionalString,
    GIT_COMMIT: optionalString,

    // Mail (docs/Email_Setup.md). EMAIL_PROVIDER: "log" (default outside production: writes
    // the recipient, masked, and subject to the log; sends nothing), "outbox" (development:
    // whole emails as .eml files in ./outbox-dev; sends nothing) or "smtp" (real sending).
    // Production requires "smtp" with SMTP_HOST, SMTP_USER, SMTP_PASSWORD and MAIL_FROM.
    EMAIL_PROVIDER: z.preprocess(emptyToUndefined, z.enum(['log', 'outbox', 'smtp']).optional()),
    SMTP_HOST: optionalString,
    /** Default: 465 when SMTP_SECURE=true, otherwise 587 (STARTTLS). */
    SMTP_PORT: optionalPort,
    SMTP_USER: optionalString,
    SMTP_PASSWORD: optionalString,
    /** true = TLS from the first byte (port 465); false = STARTTLS upgrade (port 587). */
    SMTP_SECURE: optionalBoolean,
    /** Sender address (no-reply@example.mw), or "Name <address>" when MAIL_FROM_NAME is unset. */
    MAIL_FROM: optionalString,
    /** Sender display name, e.g. Malawi Language Services. */
    MAIL_FROM_NAME: optionalString,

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

    // Payments: PayPal (USD only). The client id, mode and webhook id are admin settings
    // (payments.paypal.*); the secret is only ever here. payments.paypal.secret_ref names which
    // of these variables to use (default PAYPAL_CLIENT_SECRET).
    PAYPAL_CLIENT_SECRET: optionalString,
    PAYPAL_SANDBOX_CLIENT_SECRET: optionalString,
    PAYPAL_LIVE_CLIENT_SECRET: optionalString,
  })
  .superRefine((env, ctx) => {
    const required = (key: keyof typeof env, message: string) => {
      if (!env[key]) ctx.addIssue({ code: 'custom', path: [key], message });
    };
    if (env.STORAGE_DRIVER === 'local') {
      if (env.NODE_ENV === 'production') {
        ctx.addIssue({
          code: 'custom',
          path: ['STORAGE_DRIVER'],
          message: 'local storage is for development only; use s3 in production',
        });
      }
      required('STORAGE_SIGNING_SECRET', 'required when STORAGE_DRIVER=local');
    } else {
      for (const key of ['S3_BUCKET', 'S3_ACCESS_KEY', 'S3_SECRET_KEY'] as const) {
        required(key, 'required when STORAGE_DRIVER=s3');
      }
    }
    if (env.NODE_ENV === 'production' && env.PAYMENT_PROVIDER_MODE === 'sandbox') {
      ctx.addIssue({
        code: 'custom',
        path: ['PAYMENT_PROVIDER_MODE'],
        message:
          'the payment simulator fakes confirmations; set PAYMENT_PROVIDER_MODE=live in production',
      });
    }
    // Email: production must really send; "smtp" needs its settings in every environment.
    if (env.NODE_ENV === 'production' && env.EMAIL_PROVIDER && env.EMAIL_PROVIDER !== 'smtp') {
      ctx.addIssue({
        code: 'custom',
        path: ['EMAIL_PROVIDER'],
        message: `"${env.EMAIL_PROVIDER}" sends nothing; set EMAIL_PROVIDER=smtp in production`,
      });
    }
    if (env.NODE_ENV === 'production') {
      required('EMAIL_PROVIDER', 'required in production (smtp)');
    }
    if (env.EMAIL_PROVIDER === 'smtp') {
      required('SMTP_HOST', 'required when EMAIL_PROVIDER=smtp');
      required('MAIL_FROM', 'required when EMAIL_PROVIDER=smtp');
      if (env.NODE_ENV === 'production') {
        required('SMTP_USER', 'required in production');
        required('SMTP_PASSWORD', 'required in production');
      }
    }
    const loginRequired = env.EMAIL_PROVIDER === 'smtp' && env.NODE_ENV === 'production';
    if (!loginRequired && Boolean(env.SMTP_USER) !== Boolean(env.SMTP_PASSWORD)) {
      const key = env.SMTP_USER ? 'SMTP_PASSWORD' : 'SMTP_USER';
      ctx.addIssue({
        code: 'custom',
        path: [key],
        message: 'set SMTP_USER and SMTP_PASSWORD together',
      });
    }
    if (env.MAIL_FROM) {
      const parsed = parseMailFrom(env.MAIL_FROM);
      if (!parsed || (env.MAIL_FROM_NAME && parsed.name)) {
        ctx.addIssue({
          code: 'custom',
          path: ['MAIL_FROM'],
          message: env.MAIL_FROM_NAME
            ? 'must be a plain email address when MAIL_FROM_NAME is set'
            : 'must be an email address, or "Name <address>"',
        });
      }
    }
    if (env.PAYMENT_SIMULATOR_WEBHOOK_SECRET && env.PAYMENT_SIMULATOR_WEBHOOK_SECRET.length < 32) {
      ctx.addIssue({
        code: 'custom',
        path: ['PAYMENT_SIMULATOR_WEBHOOK_SECRET'],
        message: 'must be at least 32 characters',
      });
    }
    if (env.NODE_ENV === 'production') {
      // Refuse to boot with copied example values or guessable secrets (names only are printed).
      const secrets = [
        'JWT_ACCESS_SECRET',
        'JWT_REFRESH_SECRET',
        'STORAGE_SIGNING_SECRET',
      ] as const;
      for (const key of secrets) {
        const value = env[key];
        if (value && weakSecret(value)) {
          ctx.addIssue({
            code: 'custom',
            path: [key],
            message: 'looks like a default or weak value; use a random secret of 32+ characters',
          });
        }
      }
      if (env.JWT_ACCESS_SECRET === env.JWT_REFRESH_SECRET) {
        ctx.addIssue({
          code: 'custom',
          path: ['JWT_REFRESH_SECRET'],
          message: 'must differ from JWT_ACCESS_SECRET',
        });
      }
      const origins = env.CORS_ORIGINS.split(',').map((o) => o.trim());
      if (origins.some((o) => o === '*' || /localhost|127\.0\.0\.1/.test(o))) {
        ctx.addIssue({
          code: 'custom',
          path: ['CORS_ORIGINS'],
          message: 'list the real website origins in production (no * or localhost)',
        });
      }
    }
  });

/**
 * A secret copied from an example or easy to guess: placeholder words, or too few different
 * characters (e.g. "aaaa..." or "1234...").
 */
export function weakSecret(value: string): boolean {
  if (value.length < 32) return true;
  if (
    /change[-_ ]?me|replace|example|placeholder|your[-_ ]|secret[-_ ]?here|test|dev|xxxx/i.test(
      value,
    )
  ) {
    return true;
  }
  return new Set(value).size < 12;
}

/** "a@b.mw" -> { address }; "Name <a@b.mw>" -> { name, address }; anything else -> null. */
export function parseMailFrom(value: string): { name: string | null; address: string } | null {
  const named = /^\s*"?([^"<>]*?)"?\s*<([^<>\s]+)>\s*$/.exec(value);
  const name = named ? named[1].trim() : null;
  const address = (named ? named[2] : value).trim();
  if (!z.email().safeParse(address).success) return null;
  return { name: name || null, address };
}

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

/** How email goes out: "log" unless EMAIL_PROVIDER says otherwise (production requires smtp). */
export const emailProvider = env.EMAIL_PROVIDER ?? 'log';

/** Run the job processors inside the API process (one terminal in development). */
export const runWorkerInApi = env.RUN_WORKER_IN_API ?? env.NODE_ENV === 'development';

/** CORS_ORIGINS is a comma-separated list. */
export const corsOrigins = env.CORS_ORIGINS.split(',')
  .map((origin) => origin.trim())
  .filter(Boolean);
