/**
 * Prints the role/permission matrix from the database (read-only).
 *
 *   npm run db:matrix
 *
 * Rows are permissions, columns are roles, cells are the scope (all, team, own, org) or blank.
 */
import 'dotenv/config';
import { PrismaClient } from '@prisma/client';
import { PERMISSIONS } from '../src/config/permissions.js';

async function main(): Promise<void> {
  const prisma = new PrismaClient();
  try {
    const [roles, permissions, grants] = await Promise.all([
      prisma.roles.findMany({
        select: { id: true, slug: true },
        orderBy: [{ sort_order: 'asc' }, { slug: 'asc' }],
      }),
      prisma.permissions.findMany({ select: { id: true, code: true, is_sensitive: true } }),
      prisma.role_permissions.findMany({
        select: { role_id: true, permission_id: true, scope: true },
      }),
    ]);

    // Same order as docs/schema.sql; codes not in src/config/permissions.ts go last.
    const position = (code: string) => {
      const i = (PERMISSIONS as readonly string[]).indexOf(code);
      return i === -1 ? Number.MAX_SAFE_INTEGER : i;
    };
    permissions.sort((a, b) => position(a.code) - position(b.code) || a.code.localeCompare(b.code));

    const scopeOf = new Map(grants.map((g) => [`${g.permission_id}|${g.role_id}`, g.scope]));

    const header = ['permission', ...roles.map((r) => r.slug)];
    const rows = permissions.map((p) => [
      p.is_sensitive ? `${p.code} *` : p.code,
      ...roles.map((r) => scopeOf.get(`${p.id}|${r.id}`) ?? ''),
    ]);
    const totals = [
      'total grants',
      ...roles.map((r) => String(grants.filter((g) => g.role_id === r.id).length)),
    ];

    const widths = header.map((_, col) =>
      Math.max(...[header, ...rows, totals].map((row) => (row[col] ?? '').length)),
    );
    const line = (cells: string[]) =>
      `| ${cells.map((cell, col) => cell.padEnd(widths[col] ?? 0)).join(' | ')} |`;
    const rule = `|${widths.map((w) => '-'.repeat(w + 2)).join('|')}|`;

    console.log(line(header));
    console.log(rule);
    for (const row of rows) console.log(line(row));
    console.log(rule);
    console.log(line(totals));
    console.log(
      `\n${permissions.length} permissions, ${roles.length} roles, ${grants.length} grants. ` +
        '* = sensitive permission. Blank = no access.',
    );

    const known = new Set<string>(PERMISSIONS);
    const unknown = permissions.filter((p) => !known.has(p.code)).map((p) => p.code);
    const inDb = new Set(permissions.map((p) => p.code));
    const notInDb = PERMISSIONS.filter((code) => !inDb.has(code));
    if (unknown.length) {
      console.warn(`Warning: in database but not in permissions.ts: ${unknown.join(', ')}`);
    }
    if (notInDb.length) {
      console.warn(`Warning: in permissions.ts but not in database: ${notInDb.join(', ')}`);
    }
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err: unknown) => {
  console.error('Matrix failed:', err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
