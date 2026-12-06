import 'dotenv/config';
import { defineConfig } from 'vitest/config';
import { testEnv } from './tests/setup/test-env.js';

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts', 'tests/**/*.test.ts'],
    environment: 'node',
    setupFiles: [
      // Records responses for the API reference (npm run docs:api -- --record), and otherwise
      // fails a test whose response no longer matches docs/api-reference (drift check).
      // First, so it sees every route as the app registers it.
      './tests/setup/response-recorder.ts',
      // Fails a test when Prisma rejects a query that was only logged (see the file).
      './tests/setup/prisma-guard.ts',
    ],
    // Test files share one database; run them one at a time so they do not interfere.
    fileParallelism: false,
    // One forked worker at a time. On Windows, starting many workers at once can fail with
    // exit code 0xC0000142 (3221225794) when memory is short; files run one by one anyway.
    pool: 'forks',
    maxWorkers: 1,
    // Shared with the API reference generator: tests/setup/test-env.ts.
    env: testEnv(),
  },
});
