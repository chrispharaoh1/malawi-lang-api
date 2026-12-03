/**
 * (Re)creates the test database from docs/schema.sql, including its starter data.
 *
 *   npm run db:test:setup
 *
 * Drops and recreates the database named by DATABASE_URL_TEST (default: transcript_test on
 * the same server as DATABASE_URL). It refuses any database whose name does not end in
 * "_test", so the real database is never touched. Needs psql (installed with PostgreSQL).
 *
 * Tests do not truncate tables (settings.updated_by references users, so TRUNCATE users
 * CASCADE would wipe the starter settings); they use unique emails instead. Run this script
 * again whenever you want a clean test database.
 */
import 'dotenv/config';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolveTestDatabaseUrl, testDatabaseName } from '../tests/helpers/test-database.js';

const schemaFile = fileURLToPath(new URL('../docs/schema.sql', import.meta.url));

function psql(databaseUrl: string, database: string, args: string[]): void {
  const url = new URL(databaseUrl);
  const result = spawnSync(
    'psql',
    [
      '-h',
      url.hostname,
      '-p',
      url.port || '5432',
      '-U',
      decodeURIComponent(url.username),
      '-d',
      database,
      '-v',
      'ON_ERROR_STOP=1',
      '-q',
      ...args,
    ],
    {
      // Password passed through the environment, never on the command line or in output.
      env: { ...process.env, PGPASSWORD: decodeURIComponent(url.password) },
      stdio: ['ignore', 'ignore', 'inherit'],
    },
  );
  if (result.error) throw new Error(`Could not run psql: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`psql exited with code ${result.status}`);
}

function main(): void {
  const testUrl = resolveTestDatabaseUrl();
  const name = testDatabaseName(testUrl);
  // Identifier is safe: resolveTestDatabaseUrl only accepts names ending in _test, and we
  // also restrict the characters here before putting it into SQL.
  if (!/^[a-z0-9_]+$/.test(name)) throw new Error(`Unexpected database name "${name}"`);

  console.log(`Recreating test database "${name}" ...`);
  psql(testUrl, 'postgres', ['-c', `DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`]);
  psql(testUrl, 'postgres', ['-c', `CREATE DATABASE "${name}"`]);

  console.log('Loading docs/schema.sql ...');
  psql(testUrl, name, ['-f', schemaFile]);

  console.log(`Test database "${name}" is ready.`);
}

try {
  main();
} catch (err) {
  console.error('Test database setup failed:', err instanceof Error ? err.message : err);
  process.exitCode = 1;
}
