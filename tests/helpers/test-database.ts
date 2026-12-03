/**
 * Works out which database the tests use. Shared by vitest.config.ts and prisma/test-db.ts.
 *
 * DATABASE_URL_TEST if set, otherwise DATABASE_URL with the database name "transcript_test".
 * The name must end in "_test" so tests can never run against the real database.
 */
export const DEFAULT_TEST_DATABASE = 'transcript_test';

export function resolveTestDatabaseUrl(source: NodeJS.ProcessEnv = process.env): string {
  const explicit = source.DATABASE_URL_TEST?.trim();
  const base = source.DATABASE_URL?.trim();

  let url: URL;
  if (explicit) {
    url = new URL(explicit);
  } else if (base) {
    url = new URL(base);
    url.pathname = `/${DEFAULT_TEST_DATABASE}`;
  } else {
    throw new Error('Set DATABASE_URL (or DATABASE_URL_TEST) in .env to run the tests.');
  }

  const name = testDatabaseName(url.toString());
  if (!name.endsWith('_test')) {
    throw new Error(`Refusing to use database "${name}" for tests: its name must end in "_test".`);
  }
  if (base && new URL(base).pathname === url.pathname && new URL(base).host === url.host) {
    throw new Error('The test database must not be the same as DATABASE_URL.');
  }
  return url.toString();
}

export function testDatabaseName(databaseUrl: string): string {
  return decodeURIComponent(new URL(databaseUrl).pathname.replace(/^\//, ''));
}
