import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { ensureSuperAdmin, findMissingStarterData, readAdminInput } from '../../prisma/seed.js';
import { hashPassword, verifyPassword } from '../../src/common/crypto.js';
import { prisma } from '../../src/lib/prisma.js';

/** Thrown to roll back the transaction so the test never leaves data behind. */
class Rollback extends Error {}

async function inRolledBackTransaction(fn: Parameters<typeof prisma.$transaction>[0]) {
  await prisma
    .$transaction(async (tx) => {
      await fn(tx);
      throw new Rollback();
    })
    .catch((err: unknown) => {
      if (!(err instanceof Rollback)) throw err;
    });
}

afterAll(async () => {
  await prisma.$disconnect();
});

describe('seed', () => {
  it('finds all starter data from docs/schema.sql', async () => {
    expect(await findMissingStarterData(prisma)).toEqual([]);
  });

  it('creates the Super Admin once and does nothing on a second run (rolled back)', async () => {
    const email = `seed-test-${randomUUID()}@example.test`;
    const password = 'correct horse battery staple';
    const passwordHash = await hashPassword(password);

    await inRolledBackTransaction(async (tx) => {
      const first = await ensureSuperAdmin(tx, { email, name: 'Seed Test', passwordHash });
      expect(first.status).toBe('created');

      // Second run, with different case: citext makes it the same email.
      const second = await ensureSuperAdmin(tx, {
        email: email.toUpperCase(),
        name: 'Someone Else',
        passwordHash: 'unused',
      });
      expect(second).toEqual({ status: 'exists', userId: first.userId, hasSuperAdminRole: true });

      const user = await tx.users.findUniqueOrThrow({
        where: { id: first.userId },
        include: { user_roles_user_roles_user_idTousers: { include: { roles: true } } },
      });
      expect(user).toMatchObject({
        email,
        full_name: 'Seed Test',
        user_type: 'staff',
        status: 'active',
      });
      expect(user.email_verified_at).toBeInstanceOf(Date);
      expect(user.password_hash).not.toContain(password);
      expect(await verifyPassword(user.password_hash!, password)).toBe(true);
      expect(user.user_roles_user_roles_user_idTousers.map((ur) => ur.roles.slug)).toEqual([
        'super_admin',
      ]);
    });

    // Nothing was kept.
    expect(await prisma.users.findUnique({ where: { email } })).toBeNull();
  });

  it('reports missing SEED_ADMIN_* variables by name only', () => {
    const result = readAdminInput({ SEED_ADMIN_PASSWORD: 'secret-value-123' });
    expect(result).toEqual({
      ok: false,
      errors: ['Missing variables: SEED_ADMIN_EMAIL, SEED_ADMIN_NAME'],
    });
    expect(JSON.stringify(result)).not.toContain('secret-value-123');
  });

  it('rejects a short password without echoing it', () => {
    const result = readAdminInput({
      SEED_ADMIN_EMAIL: 'admin@example.test',
      SEED_ADMIN_PASSWORD: 'short',
      SEED_ADMIN_NAME: 'Admin',
    });
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain('"short"');
  });
});
