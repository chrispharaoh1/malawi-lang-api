import { describe, expect, it } from 'vitest';
import { envSchema, weakSecret } from './env.js';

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
});
