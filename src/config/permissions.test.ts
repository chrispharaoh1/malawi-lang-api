import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { PERMISSIONS, SCOPES, SENSITIVE_PERMISSIONS } from './permissions.js';

// The permissions are defined by the seed data in docs/schema.sql; this file must match it.
const schemaSql = readFileSync(new URL('../../docs/schema.sql', import.meta.url), 'utf8');

function seededPermissions(): { code: string; sensitive: boolean }[] {
  const block = /INSERT INTO permissions[^;]*;/.exec(schemaSql)?.[0] ?? '';
  return [...block.matchAll(/\('([a-z_]+:[a-z_]+)', '[a-z_]+', '[a-z_]+', (true|false)\)/g)].map(
    (m) => ({ code: m[1], sensitive: m[2] === 'true' }),
  );
}

describe('permission codes', () => {
  it('match docs/schema.sql exactly, in the same order', () => {
    const seeded = seededPermissions();
    expect(seeded.length).toBeGreaterThan(0);
    expect([...PERMISSIONS]).toEqual(seeded.map((p) => p.code));
  });

  it('mark the same permissions as sensitive', () => {
    const sensitive = seededPermissions()
      .filter((p) => p.sensitive)
      .map((p) => p.code);
    expect([...SENSITIVE_PERMISSIONS].sort()).toEqual(sensitive.sort());
  });

  it('use the scopes allowed by ck_role_permissions_scope', () => {
    const check = /CHECK \(scope IN \(([^)]*)\)\)/.exec(schemaSql)?.[1] ?? '';
    const allowed = [...check.matchAll(/'(\w+)'/g)].map((m) => m[1]);
    expect([...SCOPES]).toEqual(allowed);
  });
});
