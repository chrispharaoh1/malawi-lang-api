import 'dotenv/config';
import { defineConfig } from 'vitest/config';
import { resolveTestDatabaseUrl } from './tests/helpers/test-database.js';

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts', 'tests/**/*.test.ts'],
    environment: 'node',
    // Test files share one database; run them one at a time so they do not interfere.
    fileParallelism: false,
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
    },
  },
});
