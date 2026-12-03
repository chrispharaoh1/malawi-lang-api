import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { expect } from 'vitest';
import { app } from '../../src/app.js';
import { hashPassword } from '../../src/common/crypto.js';
import type { Scope } from '../../src/config/permissions.js';
import { prisma } from '../../src/lib/prisma.js';
import { PASSWORD, uniqueEmail } from './auth.js';

let passwordHash: Promise<string> | null = null;
const sharedHash = () => (passwordHash ??= hashPassword(PASSWORD));

export interface SignedInUser {
  id: string;
  email: string;
  token: string;
  auth: { Authorization: string };
}

/** Creates an active user with the given role slugs or role ids, then signs in. */
export async function createUserWithRoles(
  roles: readonly string[],
  userType: 'staff' | 'linguist' | 'client' = 'staff',
): Promise<SignedInUser> {
  const email = uniqueEmail();
  const roleRows = await prisma.roles.findMany({
    where: { OR: [{ slug: { in: [...roles] } }, { id: { in: roles.filter(isUuid) } }] },
    select: { id: true },
  });
  expect(roleRows).toHaveLength(roles.length);

  const user = await prisma.users.create({
    data: {
      email,
      full_name: `Test ${userType}`,
      user_type: userType,
      status: 'active',
      email_verified_at: new Date(),
      password_hash: await sharedHash(),
      user_roles_user_roles_user_idTousers: {
        create: roleRows.map((r) => ({ role_id: r.id })),
      },
    },
    select: { id: true },
  });

  const res = await request(app).post('/api/v1/auth/login').send({ email, password: PASSWORD });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  const token = res.body.access_token as string;
  return { id: user.id, email, token, auth: { Authorization: `Bearer ${token}` } };
}

/** Creates a custom role directly in the test database with the given permissions. */
export async function createCustomRole(
  permissions: readonly { code: string; scope: Scope }[],
  appliesTo: 'staff' | 'linguist' | 'client' = 'staff',
): Promise<{ id: string; slug: string }> {
  const suffix = randomUUID().slice(0, 8);
  const perms = await prisma.permissions.findMany({
    where: { code: { in: permissions.map((p) => p.code) } },
    select: { id: true, code: true },
  });
  const idByCode = new Map(perms.map((p) => [p.code, p.id]));
  return prisma.roles.create({
    data: {
      name: `Test role ${suffix}`,
      slug: `test_role_${suffix}`,
      applies_to: appliesTo,
      role_permissions: {
        create: permissions.map((p) => ({ permission_id: idByCode.get(p.code)!, scope: p.scope })),
      },
    },
    select: { id: true, slug: true },
  });
}

export async function roleId(slug: string): Promise<string> {
  return (await prisma.roles.findUniqueOrThrow({ where: { slug }, select: { id: true } })).id;
}

/** Number of audit_logs rows for an entity (and optionally an action). */
export function auditCount(entityId: string, action?: string): Promise<number> {
  return prisma.audit_logs.count({ where: { entity_id: entityId, ...(action && { action }) } });
}

function isUuid(value: string): boolean {
  return /^[0-9a-f-]{36}$/i.test(value);
}
