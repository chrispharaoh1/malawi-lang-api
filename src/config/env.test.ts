import { describe, expect, it } from 'vitest';
import { envSchema, parseMailFrom, weakSecret } from './env.js';

const strong = (seed: string) =>
  `${seed}-Qm7Zp2Lr9Vx4Tk8Nw3Hc6Jd1Fy5Bg0Ps`.split('').reverse().join('');

/** A production environment that passes; each test breaks one thing. */
const production = {
  NODE_ENV: 'production',
  PORT: '4000',
  DATABASE_URL: 'postgresql://app:pw@db.internal:5432/transcript?schema=public',
  JWT_ACCESS_SECRET: strong('access'),
  JWT_REFRESH_SECRET: strong('refresh'),
  CORS_ORIGINS: 'https://www.example-langs.mw',
  STORAGE_DRIVER: 's3',
  S3_BUCKET: 'media',
  S3_ACCESS_KEY: 'AKIAIOSFODNN7',
  S3_SECRET_KEY: strong('s3'),
  PAYMENT_PROVIDER_MODE: 'live',
  EMAIL_PROVIDER: 'smtp',
  SMTP_HOST: 'smtp.example-mail.test',
  SMTP_USER: 'apikey',
  SMTP_PASSWORD: strong('smtp'),
  MAIL_FROM: 'no-reply@example-langs.mw',
  MAIL_FROM_NAME: 'Malawi Language Services',
};

/** The email variables, all unset (as in a fresh .env). */
const noEmail = {
  EMAIL_PROVIDER: undefined,
  SMTP_HOST: undefined,
  SMTP_USER: undefined,
  SMTP_PASSWORD: undefined,
  MAIL_FROM: undefined,
  MAIL_FROM_NAME: undefined,
};

const problems = (overrides: Record<string, string | undefined>) => {
  const result = envSchema.safeParse({ ...production, ...overrides });
  return result.success ? [] : result.error.issues.map((i) => String(i.path[0]));
};

describe('environment validation', () => {
  it('accepts a sound production environment', () => {
    expect(problems({})).toEqual([]);
  });

  it('refuses weak or default secrets in production', () => {
    expect(weakSecret('change-me-to-a-long-random-string-please')).toBe(true);
    expect(weakSecret('a'.repeat(40))).toBe(true);
    expect(weakSecret('short')).toBe(true);
    expect(weakSecret(strong('x'))).toBe(false);
    expect(problems({ JWT_ACCESS_SECRET: 'change-me-change-me-change-me-change-me' })).toContain(
      'JWT_ACCESS_SECRET',
    );
    expect(problems({ JWT_REFRESH_SECRET: production.JWT_ACCESS_SECRET })).toContain(
      'JWT_REFRESH_SECRET',
    );
  });

  it('refuses the payment simulator and dev storage in production', () => {
    expect(problems({ PAYMENT_PROVIDER_MODE: 'sandbox' })).toContain('PAYMENT_PROVIDER_MODE');
    expect(problems({ STORAGE_DRIVER: 'local', STORAGE_SIGNING_SECRET: strong('sig') })).toContain(
      'STORAGE_DRIVER',
    );
  });

  it('refuses open or localhost CORS origins in production', () => {
    expect(problems({ CORS_ORIGINS: '*' })).toContain('CORS_ORIGINS');
    expect(problems({ CORS_ORIGINS: 'https://a.mw,http://localhost:3000' })).toContain(
      'CORS_ORIGINS',
    );
  });

  it('allows development defaults outside production', () => {
    expect(
      problems({
        NODE_ENV: 'development',
        PAYMENT_PROVIDER_MODE: 'sandbox',
        STORAGE_DRIVER: 'local',
        STORAGE_SIGNING_SECRET: strong('sig'),
        CORS_ORIGINS: 'http://localhost:3000',
      }),
    ).toEqual([]);
  });

  describe('email', () => {
    const development = {
      NODE_ENV: 'development',
      PAYMENT_PROVIDER_MODE: 'sandbox',
      CORS_ORIGINS: 'http://localhost:3000',
    };

    it('refuses to start in production without real sending', () => {
      expect(problems(noEmail)).toContain('EMAIL_PROVIDER');
      expect(problems({ EMAIL_PROVIDER: 'log' })).toEqual(['EMAIL_PROVIDER']);
      expect(problems({ EMAIL_PROVIDER: 'outbox' })).toEqual(['EMAIL_PROVIDER']);
      expect(problems({ SMTP_HOST: '' })).toEqual(['SMTP_HOST']);
      expect(problems({ MAIL_FROM: undefined })).toEqual(['MAIL_FROM']);
      expect(problems({ SMTP_USER: undefined, SMTP_PASSWORD: undefined }).sort()).toEqual([
        'SMTP_PASSWORD',
        'SMTP_USER',
      ]);
    });

    it('prints only variable names, never values, for email problems', () => {
      const result = envSchema.safeParse({ ...production, SMTP_USER: undefined });
      expect(result.success).toBe(false);
      const text = JSON.stringify(result.error!.issues);
      expect(text).not.toContain(production.SMTP_PASSWORD);
      expect(text).toContain('SMTP_USER');
    });

    it('defaults to log in development and test, with no email settings', () => {
      expect(problems({ ...development, ...noEmail })).toEqual([]);
      expect(problems({ ...development, ...noEmail, NODE_ENV: 'test' })).toEqual([]);
      const parsed = envSchema.parse({ ...production, ...development, ...noEmail });
      expect(parsed.EMAIL_PROVIDER).toBeUndefined(); // src/lib/mailer.ts then uses "log"
    });

    it('needs SMTP_HOST and MAIL_FROM for smtp in any environment', () => {
      const smtpDev = { ...development, ...noEmail, EMAIL_PROVIDER: 'smtp' };
      expect(problems(smtpDev).sort()).toEqual(['MAIL_FROM', 'SMTP_HOST']);
      // Development may use a relay without a login (e.g. a local mail catcher).
      expect(
        problems({ ...smtpDev, SMTP_HOST: 'localhost', MAIL_FROM: 'dev@example.test' }),
      ).toEqual([]);
    });

    it('wants SMTP_USER and SMTP_PASSWORD together and a real sender address', () => {
      expect(problems({ SMTP_PASSWORD: undefined })).toEqual(['SMTP_PASSWORD']);
      expect(problems({ ...development, ...noEmail, SMTP_USER: 'someone' })).toEqual([
        'SMTP_PASSWORD',
      ]);
      expect(problems({ MAIL_FROM: 'not-an-address' })).toEqual(['MAIL_FROM']);
      expect(problems({ MAIL_FROM: 'Team <team@example-langs.mw>' })).toEqual(['MAIL_FROM']);
      expect(
        problems({ MAIL_FROM: 'Team <team@example-langs.mw>', MAIL_FROM_NAME: undefined }),
      ).toEqual([]);
    });

    it('reads "Name <address>" and plain sender addresses', () => {
      expect(parseMailFrom('a@b.mw')).toEqual({ name: null, address: 'a@b.mw' });
      expect(parseMailFrom('"Malawi Lang" <a@b.mw>')).toEqual({
        name: 'Malawi Lang',
        address: 'a@b.mw',
      });
      expect(parseMailFrom('nobody')).toBeNull();
    });
  });
});
