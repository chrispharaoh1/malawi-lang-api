import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PASSWORD, expectError } from '../../../../tests/helpers/auth.js';
import {
  auditCount,
  createCustomRole,
  createUserWithRoles,
  roleId,
  type SignedInUser,
} from '../../../../tests/helpers/staff.js';
import { app } from '../../../app.js';
import { prisma } from '../../../lib/prisma.js';

const api = request(app);
const url = (userId: string) => `/api/v1/admin/users/${userId}/roles`;

let superAdmin: SignedInUser;
/** A non-Super-Admin who may manage roles. */
let roleManager: SignedInUser;

beforeAll(async () => {
  superAdmin = await createUserWithRoles(['super_admin']);
  const managerRole = await createCustomRole([
    { code: 'roles:view', scope: 'all' },
    { code: 'roles:manage', scope: 'all' },
    { code: 'requests:view', scope: 'all' },
  ]);
  roleManager = await createUserWithRoles([managerRole.id]);
});
afterAll(async () => {
  await prisma.$disconnect();
});

describe('PUT /admin/users/{userId}/roles', () => {
  it('needs roles:manage', async () => {
    const officer = await createUserWithRoles(['officer']);
    const target = await createUserWithRoles([]);
    expectError(
      await api
        .put(url(target.id))
        .set(officer.auth)
        .send({ role_ids: [], current_password: PASSWORD }),
      403,
      'PERMISSION_DENIED',
    );
  });

  it('requires re-auth: missing or wrong current_password is rejected', async () => {
    const target = await createUserWithRoles([]);
    const body = { role_ids: [await roleId('officer')] };
    expectError(
      await api.put(url(target.id)).set(superAdmin.auth).send(body),
      403,
      'REAUTH_REQUIRED',
    );
    expectError(
      await api
        .put(url(target.id))
        .set(superAdmin.auth)
        .send({ ...body, current_password: 'not-my-password' }),
      403,
      'REAUTH_REQUIRED',
    );
  });

  it('replaces the roles, sets assigned_by, audits once and applies on the next request', async () => {
    const target = await createUserWithRoles(['linguist'], 'linguist');
    expectError(await api.get('/api/v1/admin/roles').set(target.auth), 403, 'PERMISSION_DENIED');

    // A linguist account cannot get a staff role.
    expectError(
      await api
        .put(url(target.id))
        .set(superAdmin.auth)
        .send({ role_ids: [await roleId('officer')], current_password: PASSWORD }),
      409,
      'ROLE_NOT_APPLICABLE',
    );

    const staff = await createUserWithRoles(['officer']);
    const viewerRole = await createCustomRole([{ code: 'roles:view', scope: 'all' }]);
    expectError(await api.get('/api/v1/admin/roles').set(staff.auth), 403, 'PERMISSION_DENIED');

    const res = await api
      .put(url(staff.id))
      .set(superAdmin.auth)
      .send({ role_ids: [viewerRole.id], current_password: PASSWORD });
    expect(res.status).toBe(200);
    expect(res.body.roles).toEqual([
      expect.objectContaining({ id: viewerRole.id, assigned_by: superAdmin.id }),
    ]);
    expect(await auditCount(staff.id, 'user.roles.replace')).toBe(1);
    const audit = await prisma.audit_logs.findFirstOrThrow({ where: { entity_id: staff.id } });
    expect(audit).toMatchObject({
      actor_id: superAdmin.id,
      before_data: { roles: ['officer'] },
      after_data: { roles: [viewerRole.slug] },
    });

    // Officer role removed and the new role active from the very next request.
    expect((await api.get('/api/v1/admin/roles').set(staff.auth)).status).toBe(200);
    const me = await api.get('/api/v1/me').set(staff.auth);
    expect(me.body.roles).toEqual([viewerRole.slug]);
  });

  it('escalation rule 1: cannot assign a role with permissions the actor lacks', async () => {
    const target = await createUserWithRoles([]);
    const error = expectError(
      await api
        .put(url(target.id))
        .set(roleManager.auth)
        .send({ role_ids: [await roleId('officer')], current_password: PASSWORD }),
      403,
      'ESCALATION_DENIED',
    );
    expect((error.details as { permissions: unknown[] }).permissions.length).toBeGreaterThan(0);

    // A role entirely within the actor's own permissions is fine.
    const smaller = await createCustomRole([{ code: 'requests:view', scope: 'team' }]);
    expect(
      (
        await api
          .put(url(target.id))
          .set(roleManager.auth)
          .send({ role_ids: [smaller.id], current_password: PASSWORD })
      ).status,
    ).toBe(200);
  });

  it('escalation rule 2: only a Super Admin can assign super_admin or admin', async () => {
    // Even an actor holding every permission of Admin may not assign it without being Super Admin.
    const adminCopy = await prisma.role_permissions.findMany({
      where: { roles: { slug: 'admin' } },
      select: { scope: true, permissions: { select: { code: true } } },
    });
    const broadRole = await createCustomRole([
      ...adminCopy.map((rp) => ({ code: rp.permissions.code, scope: rp.scope as 'all' })),
      { code: 'roles:manage', scope: 'all' },
    ]);
    const broad = await createUserWithRoles([broadRole.id]);
    const target = await createUserWithRoles([]);

    for (const slug of ['admin', 'super_admin']) {
      expectError(
        await api
          .put(url(target.id))
          .set(broad.auth)
          .send({ role_ids: [await roleId(slug)], current_password: PASSWORD }),
        403,
        'SUPER_ADMIN_REQUIRED',
      );
    }
    const res = await api
      .put(url(target.id))
      .set(superAdmin.auth)
      .send({ role_ids: [await roleId('admin')], current_password: PASSWORD });
    expect(res.status).toBe(200);
  });

  it('escalation rule 3: nobody removes their own super_admin role', async () => {
    expectError(
      await api
        .put(url(superAdmin.id))
        .set(superAdmin.auth)
        .send({ role_ids: [await roleId('admin')], current_password: PASSWORD }),
      403,
      'CANNOT_REMOVE_OWN_SUPER_ADMIN',
    );
  });

  it('escalation rule 3: the last active Super Admin never loses the role', async () => {
    const lastOne = await createUserWithRoles(['super_admin']);
    // Test database only: make every other Super Admin inactive so `lastOne` is the last.
    await prisma.users.updateMany({
      where: {
        id: { not: lastOne.id },
        status: 'active',
        user_roles_user_roles_user_idTousers: { some: { roles: { slug: 'super_admin' } } },
      },
      data: { status: 'suspended' },
    });

    const error = expectError(
      await api
        .put(url(lastOne.id))
        .set(roleManager.auth)
        .send({ role_ids: [], current_password: PASSWORD }),
      409,
      'LAST_SUPER_ADMIN',
    );
    expect(error.message).toMatch(/last remaining Super Admin/);
    const still = await prisma.user_roles.count({
      where: { user_id: lastOne.id, roles: { slug: 'super_admin' } },
    });
    expect(still).toBe(1);
    expect(await auditCount(lastOne.id, 'user.roles.replace')).toBe(0);
  });
});
