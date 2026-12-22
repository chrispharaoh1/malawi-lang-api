import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveTestDatabaseUrl } from '../helpers/test-database.js';

/**
 * The environment every test (and the API reference generator, scripts/docs-api) runs with.
 * Never the real database: a separate *_test database (npm run db:test:setup).
 */
export function testEnv(): Record<string, string> {
  return {
    NODE_ENV: 'test',
    DATABASE_URL: resolveTestDatabaseUrl(),
    // Test-only secrets, so tests do not depend on the values in .env.
    JWT_ACCESS_SECRET: 'test-access-secret-that-is-at-least-32-characters-long',
    JWT_REFRESH_SECRET: 'test-refresh-secret-that-is-at-least-32-characters-long',
    ACCESS_TOKEN_TTL: '15m',
    REFRESH_TOKEN_TTL_DAYS: '30',
    APP_URL: 'http://localhost:3000',
    GOOGLE_CLIENT_ID: '',
    LOG_LEVEL: 'silent',
    // Files: the local driver in a temp folder, never real storage.
    STORAGE_DRIVER: 'local',
    LOCAL_STORAGE_DIR: join(tmpdir(), 'malawi-lang-api-test-storage'),
    STORAGE_SIGNING_SECRET: 'test-storage-signing-secret-at-least-32-characters',
    PUBLIC_API_URL: 'http://localhost:4000',
    SIGNED_URL_TTL_SECONDS: '300',
    UPLOAD_PART_SIZE_MB: '5',
    PUBLIC_UPLOAD_MAX_MB: '1',
    // Email: never real sending in tests, whatever .env says (tests use fake mailers).
    EMAIL_PROVIDER: 'log',
    SMTP_HOST: '',
    SMTP_USER: '',
    SMTP_PASSWORD: '',
    MAIL_FROM: '',
    MAIL_FROM_NAME: '',
    PAYMENT_PROVIDER_MODE: 'sandbox',
    PAYMENT_SIMULATOR_CONFIRM_SECONDS: '0',
    PAYMENT_SIMULATOR_WEBHOOK_SECRET: 'test-simulator-webhook-secret-of-32-characters-plus',
  };
}
