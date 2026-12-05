import 'dotenv/config';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defineConfig } from 'vitest/config';
import { resolveTestDatabaseUrl } from './tests/helpers/test-database.js';

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts', 'tests/**/*.test.ts'],
    environment: 'node',
    // Fails a test when Prisma rejects a query that was only logged (see the file).
    setupFiles: ['./tests/setup/prisma-guard.ts'],
    // Test files share one database; run them one at a time so they do not interfere.
    fileParallelism: false,
    // One forked worker at a time. On Windows, starting many workers at once can fail with
    // exit code 0xC0000142 (3221225794) when memory is short; files run one by one anyway.
    pool: 'forks',
    maxWorkers: 1,
    env: {
      NODE_ENV: 'test',
      // Never the real database: a separate *_test database (npm run db:test:setup).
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
      PAYMENT_PROVIDER_MODE: 'sandbox',
      PAYMENT_SIMULATOR_CONFIRM_SECONDS: '0',
      PAYMENT_SIMULATOR_WEBHOOK_SECRET: 'test-simulator-webhook-secret-of-32-characters-plus',
    },
  },
});
